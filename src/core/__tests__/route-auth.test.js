import assert from 'node:assert/strict'
import test from 'node:test'
import { hasStudioToken, studioTokenAuth } from '../../host/route-auth.js'

const token = 'studio-test-token'

test('route-auth：query token（URL 对象与字符串）通过', () => {
  assert.equal(hasStudioToken({ url: new URL(`http://127.0.0.1/path?token=${token}`), headers: {} }, token), true)
  assert.equal(hasStudioToken({ url: `/path?token=${token}`, headers: {} }, token), true)
  assert.equal(studioTokenAuth({ url: new URL(`http://127.0.0.1/path?token=${token}`), headers: {} }, token), 'anonymous')
})

test('route-auth：x-wiki-studio-token（Headers 与普通对象）通过', () => {
  assert.equal(hasStudioToken({ url: new URL('http://127.0.0.1/api'), headers: new Headers({ 'x-wiki-studio-token': token }) }, token), true)
  assert.equal(hasStudioToken({ url: new URL('http://127.0.0.1/api'), headers: { 'x-wiki-studio-token': token } }, token), true)
  assert.equal(studioTokenAuth({ url: new URL('http://127.0.0.1/api'), headers: { 'x-wiki-studio-token': token } }, token), 'anonymous')
})

test('route-auth：缺失或错误 token 仍要求 DSH 认证', () => {
  assert.equal(hasStudioToken({ url: new URL('http://127.0.0.1/api'), headers: {} }, token), false)
  assert.equal(hasStudioToken({ url: new URL('http://127.0.0.1/api?token=bad'), headers: { 'x-wiki-studio-token': 'bad' } }, token), false)
  assert.equal(studioTokenAuth({ url: new URL('http://127.0.0.1/api'), headers: {} }, token), 'required')
  assert.equal(hasStudioToken({ url: new URL('http://127.0.0.1/api?token='), headers: {} }, ''), false)
})
