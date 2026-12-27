/** node --test 的报告器：没有通过的测试每项写一行 JSON，由 test.mjs 决定重新运行哪些，并写明名称和原因。 */
export default async function * failures(source) {
  for await (const { type, data } of source) {
    const error = data?.details?.error
    // 父测试因子测试失败而失败时，只记子测试。
    if (type !== 'test:fail' || error?.failureType === 'subtestsFailed') continue
    yield JSON.stringify({ name: data.name, file: data.file, line: data.line, message: String(error?.cause?.message ?? error?.message ?? '').slice(0, 400) }) + '\n'
  }
}
