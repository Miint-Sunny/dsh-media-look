#!/usr/bin/env python3
"""Fetch pinned, individually approved OCR samples. Requires Pillow and pypdfium2; arXiv pages also need pypdf."""
import argparse
import base64
import concurrent.futures
import errno
import hashlib
import http.client
import io
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import socket
import ssl
import threading
from urllib.error import URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener

import pypdfium2 as pdfium
from PIL import Image, ImageOps

RENDER_LOCK = threading.Lock()  # PDFium does not support concurrent calls on separate documents.
LIMIT = 20_000_000


def _is_public_address(address):
    if isinstance(address, ipaddress.IPv4Address):
        return address.is_global and not address.is_multicast and not address.is_reserved
    if not isinstance(address, ipaddress.IPv6Address):
        return False
    if address.ipv4_mapped is not None:
        return _is_public_address(address.ipv4_mapped)
    if address.sixtofour is not None or address.teredo is not None:
        return False
    well_known_nat64 = ipaddress.IPv6Network('64:ff9b::/96')
    local_nat64 = ipaddress.IPv6Network('64:ff9b:1::/48')
    if address in well_known_nat64:
        return _is_public_address(ipaddress.IPv4Address(int(address) & 0xffffffff))
    if address in local_nat64:
        return False
    return address.is_global and not address.is_multicast and not address.is_reserved


def _public_addresses(host, resolver=socket.getaddrinfo):
    try:
        literal = ipaddress.ip_address(host)
        addresses = [literal]
    except ValueError:
        normalized = host.rstrip('.').lower()
        if normalized == 'localhost' or normalized.endswith('.localhost'):
            return []
        try:
            answers = resolver(host, None, type=socket.SOCK_STREAM)
        except OSError:
            return []
        addresses = []
        for answer in answers:
            try:
                addresses.append(ipaddress.ip_address(answer[4][0].split('%', 1)[0]))
            except (IndexError, TypeError, ValueError):
                return []
    return [address.compressed for address in addresses] if addresses and all(_is_public_address(address) for address in addresses) else []


def _valid_https_url(url):
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme.lower() != 'https' or not parsed.hostname or parsed.username or parsed.password:
        return None
    if port not in (None, 443):
        return None
    return parsed.hostname


def _resolve_public_target(url, resolver=socket.getaddrinfo):
    host = _valid_https_url(url)
    if host is None:
        raise URLError('样张网址必须是 HTTPS 公网地址，且不能包含凭据或非标准端口')
    addresses = _public_addresses(host, resolver)
    if not addresses:
        raise URLError('样张请求目标不是公网地址')
    parsed = urlsplit(url)
    return host, parsed.port or 443, addresses


def _is_public_host(host, resolver=socket.getaddrinfo):
    return bool(_public_addresses(host, resolver))


def _is_public_redirect_target(url, resolver=socket.getaddrinfo):
    try:
        _resolve_public_target(url, resolver)
        return True
    except (URLError, ValueError):
        return False


class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, addresses, **kwargs):
        self.addresses = tuple(addresses)
        super().__init__(host, **kwargs)

    def connect(self):
        failures = []
        for address in self.addresses:
            try:
                self.sock = self._create_connection((address, self.port), self.timeout, self.source_address)
                break
            except OSError as error:
                failures.append(error)
        else:
            raise failures[-1] if failures else OSError('DNS returned no checked public addresses')
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError as error:
            if error.errno != errno.ENOPROTOOPT:
                raise
        if self._tunnel_host:
            self._tunnel()


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, addresses, proxy_tls_servername=None, **kwargs):
        self.addresses = tuple(addresses)
        self.proxy_tls_servername = proxy_tls_servername
        super().__init__(host, **kwargs)

    def connect(self):
        failures = []
        for address in self.addresses:
            try:
                self.sock = self._create_connection((address, self.port), self.timeout, self.source_address)
                break
            except OSError as error:
                failures.append(error)
        else:
            raise failures[-1] if failures else OSError('DNS returned no checked public addresses')
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError as error:
            if error.errno != errno.ENOPROTOOPT:
                raise
        if self.proxy_tls_servername:
            self.sock = self._context.wrap_socket(self.sock, server_hostname=self.proxy_tls_servername)
        if self._tunnel_host:
            self._tunnel()
        server_hostname = getattr(self, '_tls_server_hostname', None) or self._tunnel_host or self.host
        self.sock = self._context.wrap_socket(self.sock, server_hostname=server_hostname)

    def set_tunnel(self, host, port=None, headers=None):
        super().set_tunnel(host, port, headers)
        if ':' in self._tunnel_host:
            host_header = next((name for name in self._tunnel_headers if name.lower() == 'host'), 'Host')
            self._tunnel_headers[host_header] = f'[{self._tunnel_host}]:{self._tunnel_port}'


class _PinnedProxyHandler(ProxyHandler):
    def proxy_open(self, req, proxy, type):
        parsed = urlsplit(proxy)
        req._media_look_proxy_scheme = 'https' if parsed.scheme.lower() == 'https' else 'http'
        return super().proxy_open(req, proxy, type)


class _PinnedHTTPHandler(HTTPHandler):
    handler_order = 499

    def __init__(self, resolver=socket.getaddrinfo):
        super().__init__()
        self.resolver = resolver
        self._context = ssl.create_default_context()

    def http_open(self, req):
        addresses = _resolve_public_target(req.full_url, self.resolver)[2]
        factory = lambda host, **kwargs: _PinnedHTTPConnection(host, addresses, **kwargs)
        return self.do_open(factory, req)

    def https_open(self, req):
        target_host, target_port, target_addresses = _resolve_public_target(req.full_url, self.resolver)
        original_tunnel_host = getattr(req, '_tunnel_host', None)
        if original_tunnel_host:
            proxy = urlsplit('//' + req.host)
            if not proxy.hostname:
                raise URLError('配置的 HTTPS 代理地址无效')
            proxy_addresses = _proxy_addresses(proxy.hostname, self.resolver)
            if not proxy_addresses:
                raise URLError('配置的 HTTPS 代理主机无法解析')
            proxy_tls_servername = proxy.hostname if getattr(req, '_media_look_proxy_scheme', '') == 'https' else None
            tunnel_ip = target_addresses[0]
            tunnel_authority = f'[{tunnel_ip}]:{target_port}' if ':' in tunnel_ip else f'{tunnel_ip}:{target_port}'
            req._tunnel_host = tunnel_authority
            def factory(host, **kwargs):
                connection = _PinnedHTTPSConnection(host, proxy_addresses, proxy_tls_servername, **kwargs)
                connection._tls_server_hostname = target_host
                return connection
            try:
                return self.do_open(factory, req, context=self._context)
            finally:
                req._tunnel_host = original_tunnel_host
        factory = lambda host, **kwargs: _PinnedHTTPSConnection(host, target_addresses, **kwargs)
        return self.do_open(factory, req, context=self._context)


class _PublicRedirectHandler(HTTPRedirectHandler):
    """拒绝跳出 HTTPS/443 或携带凭据的跳转；下一跳由 pinned handler 检查并固定连接 IP。"""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urljoin(req.full_url, newurl)
        if _valid_https_url(target) is None:
            raise URLError('重定向必须保持 HTTPS 443，且不能包含凭据')
        return super().redirect_request(req, fp, code, msg, headers, target)


def _proxy_addresses(host, resolver=socket.getaddrinfo):
    try:
        literal = ipaddress.ip_address(host)
        return [literal.compressed]
    except ValueError:
        try:
            answers = resolver(host, None, type=socket.SOCK_STREAM)
        except OSError:
            return []
        addresses = []
        for answer in answers:
            try:
                addresses.append(ipaddress.ip_address(answer[4][0].split('%', 1)[0]).compressed)
            except (IndexError, TypeError, ValueError):
                return []
        return addresses


def _open_sample_url(request, timeout, resolver=socket.getaddrinfo):
    opener = build_opener(_PinnedProxyHandler(), _PinnedHTTPHandler(resolver), _PublicRedirectHandler())
    return opener.open(request, timeout=timeout)


def request(url, limit, span=None, total=None, resolver=socket.getaddrinfo):
    headers = {"Accept-Encoding": "identity"}
    if span:
        start, end = span
        headers["Range"] = f"bytes={start}-{end}"
        limit = end - start + 1
    with _open_sample_url(Request(url, headers=headers), timeout=45, resolver=resolver) as res:
        if span:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", res.headers.get("Content-Range", ""))
            if res.status != 206 or not match or tuple(map(int, match.groups()[:2])) != tuple(span):
                raise ValueError("Origin did not honor the exact requested byte range")
            if total is not None and int(match[3]) != total:
                raise ValueError("Remote source size changed")
        elif res.status != 200:
            raise ValueError(f"Unexpected HTTP status {res.status}")
        if int(res.headers.get("Content-Length", 0)) > limit:
            raise ValueError("Response exceeds the byte budget")
        data = res.read(limit + 1)
        if len(data) > limit or (span and len(data) != limit):
            raise ValueError("Response length outside the byte budget")
        return data


class RangePDF(io.RawIOBase):
    """Seek a versioned paper over strict 206 requests with a hard transfer cap."""
    block = 8192

    def __init__(self, url, size):
        self.url, self.size, self.position = url, size, 0
        self.blocks, self.downloaded, self.requests = {}, 0, 0
        self.cap = min(size // 2, 4_000_000)

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=os.SEEK_SET):
        pos = offset + (0 if whence == os.SEEK_SET else self.position if whence == os.SEEK_CUR else self.size)
        if pos < 0:
            raise ValueError("Negative PDF seek")
        self.position = pos
        return pos

    def readinto(self, buffer):
        size = min(len(buffer), self.size - self.position)
        if size <= 0:
            return 0
        begin = self.position
        last = (begin + size - 1) // self.block
        block = begin // self.block
        while block <= last:
            if block in self.blocks:
                block += 1
                continue
            stop = block
            while stop < last and stop + 1 not in self.blocks:
                stop += 1
            a, b = block * self.block, min(self.size, (stop + 1) * self.block) - 1
            if self.downloaded + b - a + 1 > self.cap or self.requests >= 150:
                raise ValueError("Selected page exceeded the PDF partial-transfer budget")
            data = request(self.url, b-a+1, [a,b], self.size)
            self.downloaded += len(data)
            self.requests += 1
            for i in range(block, stop+1):
                self.blocks[i] = data[(i-block)*self.block:(i-block+1)*self.block]
            block = stop + 1
        out = 0
        while out < size:
            block, off = divmod(begin+out, self.block)
            chunk = self.blocks[block][off:off+size-out]
            buffer[out:out+len(chunk)] = chunk
            out += len(chunk)
        self.position += out
        return out


def paper_page(spec):
    from pypdf import PdfReader, PdfWriter
    remote = RangePDF(spec["url"], spec["sourceBytes"])
    reader = PdfReader(io.BufferedReader(remote, buffer_size=8192), strict=True)
    page = reader.pages[spec["page"]-1]
    writer = PdfWriter()
    writer.add_page(page, excluded_keys=("/Annots", "/B", "/AA", "/Thumb", "/Metadata"))
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue(), {"sourcePage":spec["page"], "sourceBytes":remote.size,
                               "rangeBytes":remote.downloaded, "rangeRequests":remote.requests}


def origin_pdfium(data):
    with RENDER_LOCK:
        with pdfium.PdfDocument(data) as doc:
            if len(doc) != 1:
                raise ValueError("Expected exactly one source PDF page")
            page = doc[0]
            try:
                width, height = page.get_size()
                if min(width, height) <= 0 or not math.isfinite(width+height):
                    raise ValueError("Invalid page size")
                scale = min(400/72, 2048/max(width,height))
                bitmap = page.render(scale=scale)
                try:
                    return bitmap.to_pil().convert("RGB")
                finally:
                    bitmap.close()
            finally:
                page.close()


def input_image(blob, suffix):
    if suffix == ".pdf":
        return origin_pdfium(blob)
    with Image.open(io.BytesIO(blob)) as source:
        if source.width * source.height > 40_000_000:
            raise ValueError("Image exceeds decoded pixel budget")
        image = ImageOps.exif_transpose(source).convert("RGB")
        image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
        return image


def omnidoc_truth(page):
    meta = page["page_info"]
    w, h = meta["width"], meta["height"]
    blocks = [b for b in page["layout_dets"] if not b.get("ignore")]
    boxes, latex, text = [], [], []
    for block in sorted(blocks, key=lambda b:b.get("order") if isinstance(b.get("order"), int) else 10**9):
        kind = block.get("category_type")
        if kind == "figure" and block.get("poly"):
            pts = block["poly"]
            x1,y1,x2,y2 = min(pts[::2])/w,min(pts[1::2])/h,max(pts[::2])/w,max(pts[1::2])/h
            boxes.append([x1,y1,x2-x1,y2-y1])
        if block.get("latex"):
            latex.append(block["latex"])
        else:
            latex.extend(span["latex"] for span in block.get("line_with_spans",[]) if span.get("latex"))
        if block.get("text"):
            text.append(block["text"])
    out = {"figureBoxes":boxes}
    if latex: out["latex"] = latex
    if text: out["text"] = "\n".join(text)
    return out


def paper_truth(blob, spec):
    # Both pinned second pages were inspected visually. They contain body text
    # and a contents list respectively, and no figures or ruled tables.
    from pypdf import PdfReader
    text = PdfReader(io.BytesIO(blob)).pages[0].extract_text()
    return {"text":text, "figureBoxes":[], "tables":[]}, [{"url":spec["url"],
            "page":spec["page"], "method":"author PDF text layer; visual verification of absent figures and tables"}]


def get_sample(spec, annotation=None):
    """`annotation` holds the bytes of a local copy of the pinned OmniDocBench.json; omni truth records are then sliced from it instead of requested."""
    source = spec["source"]
    truth, context, refs = {}, {}, []
    if source == "lighton":
        live = json.loads(request("https://huggingface.co/api/datasets/"+spec["repo"]+"?expand=sha", 10000))
        if live["sha"] != spec["revision"]:
            raise ValueError("Dataset viewer revision changed")
        row = json.loads(request(spec["url"], 3_000_000))["rows"][0]
        if row["row_idx"] != spec["row"] or row.get("truncated_cells"):
            raise ValueError("Single row is truncated or mismatched")
        blob = base64.b64decode(row["row"]["pdf"], validate=True)
        boxes = []
        for x1,y1,x2,y2 in row["row"]["bboxes"]:
            if not (0 <= x1 < x2 <= 1000 and 0 <= y1 < y2 <= 1000):
                raise ValueError("Invalid ground-truth bounding box")
            boxes.append([x1/1000,y1/1000,(x2-x1)/1000,(y2-y1)/1000])
        truth = {"figureBoxes":boxes}
        refs.append({"url":spec["url"],"field":"bboxes","coordinates":"xyxy/1000 to normalized xywh"})
    elif source == "arxiv":
        blob, context = paper_page(spec)
        truth, refs = paper_truth(blob, spec)
    else:
        blob = request(spec["url"], LIMIT)
        if "sha256" in spec and (len(blob) != spec["bytes"] or hashlib.sha256(blob).hexdigest() != spec["sha256"]):
            raise ValueError("Source image differs from the pinned size and SHA-256")
        for span in spec["ranges"]:
            if source == "omni" and annotation is not None:
                record = annotation[span[0]:span[1]+1]
            else:
                record = request(spec["gold"], span[1]-span[0]+1, span)
            label = json.loads(record)
            refs.append({"url":spec["gold"],"byteRange":span,"sha256":hashlib.sha256(record).hexdigest()})
            if source == "omni":
                if label["page_info"]["image_path"] != spec["sourcePath"]:
                    raise ValueError("Annotation points to another image")
                truth = omnidoc_truth(label)
                context["pageAttributes"] = label["page_info"]["page_attribute"]
            elif label["pdf"] != spec["sourcePath"]:
                raise ValueError("Annotation points to another PDF")
            elif source == "olm":
                truth.setdefault("latex", []).append(label["math"])
                refs[-1]["ruleID"] = label["id"]
            else:
                truth.setdefault("chartRules", []).append(json.loads(label["rule"]))
                refs[-1]["ruleID"] = label["id"]
    suffix = ".pdf" if blob.startswith(b"%PDF") else Path(spec.get("sourcePath","")).suffix.lower()
    if suffix not in (".pdf",".jpg",".png",".jpeg"):
        raise ValueError("Unexpected page format")
    return blob,suffix,truth,context,refs


def save_sample(spec, root, annotation=None):
    name = spec["id"]
    blob,suffix,truth,context,refs = get_sample(spec, annotation)
    image = input_image(blob,suffix)
    src = root / (name+suffix)
    png = root / (name+"-input.png")
    src.write_bytes(blob)
    image.save(png)
    return {"id":name,"input":png.name,"original":src.name,
            "sha256":hashlib.sha256(blob).hexdigest(),"inputSha256":hashlib.sha256(png.read_bytes()).hexdigest(),
            "bytes":len(blob),"size":list(image.size),"sourceURL":spec["url"],"sourceRevision":spec["revision"],
            "license":spec["license"],"source":spec["source"],"truth":truth,"truthRefs":refs,
            "truthStatus": {"olm":"upstream selected formula probes","parse":"upstream selected chart data-point rules",
                "lighton":"upstream figure boxes","omni":"upstream page annotation","arxiv":"author text layer; visually verified absence of figures/tables"}[spec["source"]],
            **({"cloudAllowed":False} if spec["source"] == "omni" else {}), **context}


def record_ranges(path):
    """Return the file bytes and, per image_path, the UTF-8 byte range [start of the record's line, closing brace]."""
    raw = Path(path).read_bytes()
    text = raw.decode("utf-8")
    decoder, ranges = json.JSONDecoder(), {}
    pos = text.index("[") + 1
    offset = len(text[:pos].encode("utf-8"))
    while True:
        index = line = pos
        while text[index] in " \t\r\n,":
            if text[index] == "\n":
                line = index + 1
            index += 1
        if text[index] == "]":
            break
        page, end = decoder.raw_decode(text, index)
        name = page["page_info"]["image_path"]
        if name in ranges:
            raise ValueError("Annotation lists one image twice: "+name)
        length = len(text[pos:end].encode("utf-8"))
        ranges[name] = [offset+len(text[pos:line].encode("utf-8")), offset+length-1]
        offset += length
        pos = end
    return raw, ranges


def locate(specs, spec_path, annotation):
    """Check every omni entry's range against the local annotation and add the missing ones after `gold`."""
    raw, ranges = record_ranges(annotation)
    print("annotation", len(raw), "bytes, SHA-256", hashlib.sha256(raw).hexdigest(), flush=True)
    added = checked = 0
    for i, spec in enumerate(specs):
        if spec["source"] != "omni":
            continue
        found = ranges.get(spec["sourcePath"])
        if not found:
            raise ValueError("Annotation has no record for "+spec["id"])
        if "ranges" in spec:
            if spec["ranges"] != [found]:
                raise ValueError("Recorded range differs from the annotation for "+spec["id"])
            checked += 1
            continue
        entry = {}
        for key, value in spec.items():
            entry[key] = value
            if key == "gold":
                entry["ranges"] = [found]
        specs[i] = entry
        added += 1
    spec_path.write_text(json.dumps(specs, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
    print("omni ranges: checked", checked, "added", added, flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--group",choices=["public","zh","en"],default="public",
                   help="public: the 28 pages in public-l3; zh: the omz- Chinese pages in public-zh; en: the ome- English pages in public-en")
    p.add_argument("--output",type=Path)
    p.add_argument("--sources",nargs="+",choices=["olm","parse","omni","lighton","arxiv"])
    p.add_argument("--locate",type=Path,metavar="OmniDocBench.json",
                   help="fill missing omni byte ranges from a local copy of the pinned annotation and check the existing ones")
    p.add_argument("--annotation",type=Path,metavar="OmniDocBench.json",
                   help="read omni truth records from this local copy of the pinned annotation instead of byte-range requests; images are still downloaded")
    opts = p.parse_args()
    spec_path=Path(__file__).with_name("ocr-bench-public.json")
    specs=json.loads(spec_path.read_text(encoding="utf-8"))
    if opts.locate:
        locate(specs,spec_path,opts.locate)
        return
    annotation=opts.annotation.read_bytes() if opts.annotation else None
    if annotation is not None:
        print("annotation", len(annotation), "bytes, SHA-256", hashlib.sha256(annotation).hexdigest(), flush=True)
    root=opts.output or Path.home()/".media-look/ocr/bench"/{"public":"public-l3","zh":"public-zh","en":"public-en"}[opts.group]
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    manifest_path=root/"manifest.json"
    manifest=json.loads(manifest_path.read_text()) if manifest_path.exists() else {"samples":[],"unavailable":[]}
    selected=[s for s in specs if s.get("group","public")==opts.group and (not opts.sources or s["source"] in opts.sources)]
    existing={s["id"]:s for s in manifest["samples"]}
    unavailable={s["id"]:s for s in manifest["unavailable"]}
    todo=[]
    for s in selected:
        previous=existing.get(s["id"])
        if previous:
            for field,digest in [("original","sha256"),("input","inputSha256")]:
                if hashlib.sha256((root/previous[field]).read_bytes()).hexdigest()!=previous[digest]:
                    raise ValueError("Previous artifact checksum mismatch for "+s["id"])
            continue
        todo.append(s)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        submitted={pool.submit(save_sample,s,root,annotation):s for s in todo}
        for future in concurrent.futures.as_completed(submitted):
            s=submitted[future]; name=s["id"]
            try:
                existing[name]=future.result()
                unavailable.pop(name,None)
                print(name,"verified",flush=True)
            except Exception as err:
                unavailable[name]={"id":name,"error":str(err),"sourceURL":s["url"]}
                print(name,"unavailable:",type(err).__name__,str(err),flush=True)
            manifest["samples"]=[existing[s["id"]] for s in specs if s["id"] in existing]
            manifest["unavailable"]=list(unavailable.values())
            tmp=manifest_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+"\n")
            tmp.replace(manifest_path)
    if any(s["id"] in unavailable for s in selected):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
