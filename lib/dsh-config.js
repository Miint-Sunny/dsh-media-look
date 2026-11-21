/** DSH 入口的配置：用宿主提供的 schemastery 建共用的配置定义。 */
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from './config.js'

export const { Config, resolveConfig } = createConfig(Schema)
