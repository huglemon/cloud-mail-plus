/**
 * [INPUT]: Node 测试运行器与 readScope。
 * [OUTPUT]: 验证跨页勾选、整页边界与确认快照。
 * [POS]: 一键已读范围的前端单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readScope } from './read-scope.js'

const fixture = () => Array.from({length: 103}, (_, i) => ({emailId: i + 1, type: 0, unread: 0}))

test('未选时仅限当前页，最后一页按实际数量截取', () => {
  const rows = fixture()
  const page = readScope(rows, 1, 50)
  assert.equal(page.from, 51)
  assert.equal(page.to, 100)
  assert.deepEqual(page.ids, rows.slice(50, 100).map(row => row.emailId))
  assert.deepEqual(readScope(rows, 2, 50).ids, [101,102,103])
  assert.deepEqual(readScope([], 0, 50).ids, [])
})

test('跨页勾选优先，跳过已读和发件，确认后不纳入新邮件', () => {
  const rows = fixture()
  for (const i of [2,3,4,100]) rows[i].checked = true
  rows[3].type = 1
  rows[4].unread = 1
  const snapshot = readScope(rows, 1, 50)
  rows[1].checked = true
  assert.deepEqual(snapshot.ids, [3,101])
  assert.equal(snapshot.selected, true)
})

test('仅勾选已读邮件时不会误操作整页', () => {
  const rows = fixture()
  rows[0].checked = true
  rows[0].unread = 1
  assert.deepEqual(readScope(rows, 0, 50).ids, [])
})
