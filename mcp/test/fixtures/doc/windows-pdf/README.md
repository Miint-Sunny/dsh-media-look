# Windows PDF 合成样张

简体中文 | [English](README.en.md)

这些静态样张均为自编测试数据，可复制到任意平台；它们不代表 Windows 已获得产品支持。用 `node scripts/check-windows-pdf.mjs` 检查文字层和错误处理。

- `mixed.pdf` 有三页。第 1 页含 Helvetica 英文和使用 Adobe-GB1 CMap 的未嵌入字体中文。第 2 页只有一张小图。第 3 页用 ToUnicode 表表示三个数学符号，并设置裁剪框和旋转。大纲含两条内部书签、一条外链和一段仅用于检查的文档打开动作。
- `many.pdf` 有 500 页 Times-Roman 的不同编号短文字，用于测量读取时间和内存。
- `poster.pdf` 的首尾页分别用于 A0 和超宽页面降 DPI，中间两页用于常规页面批量渲染。
- `large-page.pdf` 的页面为 20,000 × 10,000 点，文字可读，页面图在最低 24 DPI 下仍超限。
- `zero.pdf` 的页树为空。`truncated.pdf` 只保留 `mixed.pdf` 的前 850 字节。
- `locked.pdf` 和 `owner-only.pdf` 由现有 `pdf-fixture.jxa.js` 用合成样张一次生成。前者要求打开密码，后者可打开但禁止复制。
