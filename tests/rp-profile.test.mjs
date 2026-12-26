import test from 'node:test'
import assert from 'node:assert/strict'
import { RP_TUNING_PROFILE, RP_TUNING_GUARDRAILS } from '../lib/rp-profile.js'
import { DEFAULT_SETTINGS } from '../lib/state.js'

test('RP profile keys all exist in DEFAULT_SETTINGS', () => {
  for (const key of Object.keys(RP_TUNING_PROFILE)) {
    assert.ok(Object.hasOwn(DEFAULT_SETTINGS, key), `unknown setting key: ${key}`)
  }
})

test('RP profile keeps isolation, relevance threshold and safe defaults', () => {
  assert.equal(RP_TUNING_PROFILE.domainIsolation, true)
  assert.equal(RP_TUNING_PROFILE.relevanceThreshold, DEFAULT_SETTINGS.relevanceThreshold)
  assert.equal(RP_TUNING_PROFILE.autoLinkMode, 'suggest')
  assert.equal(RP_TUNING_PROFILE.curatorReviewMode, 'auto')
  assert.ok(RP_TUNING_PROFILE.privateTopK >= 4 && RP_TUNING_PROFILE.privateTopK <= 6)
  assert.ok(RP_TUNING_PROFILE.turnTokens >= 300 && RP_TUNING_PROFILE.turnTokens <= 400)
  assert.ok(Object.keys(RP_TUNING_GUARDRAILS).length >= 4)
})
