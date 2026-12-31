/**
 * ACP 模型本身只有 id 和名字（CLI 不给倍率），倍率要从账号的网页菜单里补。
 * 这条测补得对不对、以及补不到时不瞎填。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { _internal } from '../index.mjs'

test('ACP 模型从网页清单里抄倍率与更大的上下文', () => {
  const models = [
    { modelId: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' },
    { modelId: 'seed-2-2-preview', name: '豆包 2.2 Turbo' },
    { modelId: 'person-unknown-xyz', name: '未知模型' },
  ]
  const catalog = {
    'deepseek-v4-1-flash': { rate: 0.01, limit: { context: 1_000_000 } },
    'seed-2-2-preview': { rate: 0.05, limit: { context: 256_000 } },
    'glm-5-4': { rate: 0.8, limit: { context: 300_000 } },
  }
  const out = _internal.acpMagpieModels(models, catalog)
  assert.equal(out['acp-deepseek-v4-1-flash'].rate, 0.01)
  assert.equal(out['acp-deepseek-v4-1-flash'].limit.context, 1_000_000, '更大的上下文要抄过来')
  assert.equal(out['acp-seed-2-2-preview'].rate, 0.05)
  assert.equal(out['acp-seed-2-2-preview'].limit.context, 256_000, '不比默认大就别改')
  assert.equal(out['acp-unknown-xyz'].rate, undefined, '查不到的模型不许瞎填')
})

test('没有清单时保持原样（CLI 独有账号没有网页倍率可抄）', () => {
  const out = _internal.acpMagpieModels([{ modelId: 'seed-lite-7b', name: '豆包 2.1 Lite' }])
  assert.equal(out['acp-seed-lite-7b'].rate, undefined)
  assert.equal(out['acp-seed-lite-7b'].limit.context, 256_000)
})
