import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { drillDefaults, presetValues } from '../difficulty-settings.js'
import { meleeRange } from '../melee-range.js'
import {
  fieldCount,
  packTrainerDocument,
  readRecord,
  recordParts,
  recordUpdate,
  unpackTrainerDocument,
} from '../native/save-codec.js'

const reference = {
  format: 'parry-trainer',
  version: 3,
  nextId: 42,
  settings: 'preset=50,version=5',
  profiles: [
    { id: 1, name: '早起 🐾', settings: 'preset=50,version=5,timer=318' },
    { id: 8, name: 'Scout 🐸🦊🍋⭐🐾🌝🎲🍄🌳🎮', loadout: { hero: 'hero_atlas', items: [] } },
    {
      id: 39,
      name: 'Armoured',
      loadout: { hero: 'hero_atlas', items: [{ id: 12, slot: 23, state: 0, imbues: [1] }] },
      settings: 'preset=50,version=5,timer=318',
    },
  ],
}
const asRecord = (parts) => Object.fromEntries(Object.entries(recordUpdate(parts)).map(([key, v]) => [key, v.set]))
test('account codec preserves an attached build, all saved IDs and Unicode, and clears old trailing fields', () => {
  const original = JSON.stringify(reference),
    parts = recordParts(packTrainerDocument(reference))
  assert.deepEqual(JSON.parse(readRecord(asRecord(parts))), JSON.parse(original))
  assert.ok(parts.length > 1)
  const small = { ...reference, profiles: [] },
    updated = { ...asRecord(parts), ...asRecord(recordParts(packTrainerDocument(small))) }
  assert.equal(Object.keys(updated).length, fieldCount)
  assert.deepEqual(JSON.parse(readRecord(updated)), small)
  assert.equal(readRecord({}), undefined)
  assert.throws(() => readRecord({ p0: '', p3: 'leftovers' }))
  const manifest = JSON.parse(fs.readFileSync(new URL('../native/persistence.json', import.meta.url)))
  assert.deepEqual(Object.keys(manifest.persist[0].fields).sort(), Object.keys(updated).sort())
})
test('an over-capacity save is rejected and every accepted field respects UTF-8 bytes', () => {
  assert.equal(recordParts('x'.repeat(fieldCount * 250 + 1)), undefined)
  assert.ok(recordParts('x'.repeat(fieldCount * 250)))
  const payload = ('a'.repeat(249) + '🌍é').repeat(25),
    segments = recordParts(payload)
  assert.equal(segments.join(''), payload)
  assert.ok(segments.every((s) => Buffer.byteLength(s) <= 250 && s.isWellFormed()))
  assert.throws(() => unpackTrainerDocument('[1,1,[],["X"],0,[]]'))
})
const file = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8')

// Drive the same typed tree the game sees, without opening the installed game.
function trainerView(page = 'Saved') {
  const player = { slot: 2, pawn: () => ({ health: 100 }) }
  const settings = { ...drillDefaults, ...presetValues(50), preset: 50 }
  const session = { phase: 'ready' }
  const changeSetting = (key, value) => {
    if (key === 'preset') Object.assign(settings, drillDefaults, presetValues(Number(value)), { preset: Number(value) })
    else settings[key] = value
    return true
  }
  const committed = [], ringEvents = []
  let now = 0
  let tree
  const node = (kind, props = {}, key) => ({ kind, ...props, key })
  const api = vm.createContext({
    heroes: [], jsx: node, show(_, children) { tree = children }, simulationTime: () => now,
    session, trainerSetting: key => settings[key], changeSetting,
    resetSettings: () => changeSetting('preset', '50'), drillDefaults, presetValues, meleeRange, soulStats: () => ({}), scoreFields: () => ({}),
    settingsSnapshot: () => reference.settings, characterFields: () => ({}),
    characterChanging: () => false, nativeStorageLoading: () => false,
    nativeLibraryStatus: () => ({ ready: true }), nativeBackupAvailable: () => true,
    setRangePreview: args => ringEvents.push(args), clearRangePreview: () => ringEvents.push('off'),
    rangePreviewVisible: () => Boolean(ringEvents.length && ringEvents.at(-1) !== 'off'),
    arenaHud: () => null, closeButton: () => null, palette: {},
    column: (children) => node('panel', { children }), row: (children) => node('panel', { children }),
    text: (text, style) => node('label', { text, style }), heading: (text) => node('label', { text }), note: (text) => node('label', { text }),
    button: (text, onPress, style = {}) => node('button', { text, onPress, ...style }),
    exportTrainerData: () => JSON.stringify(reference),
    backupProblem: (raw) => raw === '{}' ? 'Invalid backup' : undefined,
    importNativeDocument: (owner, raw, done) => { committed.push({ owner, raw }); done('Imported.') },
  })
  const source = file('native/interface.ts').replace(/^import .*$/gm, '').replace(/^export /gm, '')
  vm.runInContext(stripTypeScriptTypes(source), api)
  const view = vm.runInContext('TrainerInterface', api)
  const ui = new view(player)
  ui.preview(page, 'Backups')
  function find(kind, text) {
    const walk = (value) => Array.isArray(value) ? value.flatMap(walk) : value?.kind ? [value, ...walk(value.children)] : []
    return walk(tree).find((item) => item.kind === kind && (text === undefined || item.text === text || item.key === text))
  }
  return { committed, find, player, settings, session, ui, ringEvents,
    tick(t) { now = t; ui.update(true) } }
}

test('adjusting each distance highlights that ring, then resumes an enabled preview until the session begins', () => {
  const { find, player, ringEvents, session, tick } = trainerView('Opponents')
  find('button', 'Show range rings').onPress()
  assert.equal(ringEvents.at(-1), 'inspect 50 100 50')
  for (const [key, value, command] of [['min', 25, 'min 25 100 50'],
    ['bias', 70, 'favored 25 100 70'], ['max', 85, 'max 25 85 70']]) {
    find('slider', 'melee_' + key + '-slider').onChange(player, value)
    assert.equal(ringEvents.at(-1), command)
  }
  tick(2)
  assert.equal(ringEvents.at(-1), 'inspect 25 85 70')
  find('button', 'Hide range rings').onPress()
  assert.equal(ringEvents.at(-1), 'off')
  find('button', 'Show range rings').onPress()
  session.phase = 'countdown'
  tick(3)
  assert.equal(find('button', 'Show range rings').disabled, true)
  session.phase = 'finished'
  session.reason = 'stopped'
  tick(6)
  assert.ok(find('button', 'Show range rings'))
})

test('native Detail View shows and releases the range guides outside a session', () => {
  const { find, player, ringEvents, session, tick } = trainerView('Opponents')
  const observer = find('detailView')
  observer.onChange(player, true)
  tick(2)
  assert.equal(ringEvents.at(-1), 'inspect 50 100 50')
  observer.onChange(player, false)
  assert.equal(ringEvents.at(-1), 'off')
  find('button', 'Show range rings').onPress()
  observer.onChange(player, true)
  observer.onChange(player, false)
  assert.equal(ringEvents.at(-1), 'inspect 50 100 50')
  session.phase = 'countdown'
  tick(3)
  assert.equal(find('detailView'), undefined)
  const count = ringEvents.length
  observer.onChange(player, true)
  tick(4)
  assert.equal(ringEvents.length, count)
})

test('typed backups export plain text and replace data only after current-player confirmation', () => {
  const { committed, find, player } = trainerView()
  find('button', 'Export backup').onPress()
  assert.deepEqual(JSON.parse(find('documentOutput').text), reference)
  const raw = JSON.stringify({ ...reference, profiles: [{ id: 1, name: '雪🌿', settings: reference.settings }] })
  const form = find('documentInput')
  form.onSubmit({ slot: 8 }, raw)
  assert.equal(find('button', 'Confirm'), undefined)
  form.onSubmit(player, '{}')
  assert.ok(find('label', 'Invalid backup'))
  form.onSubmit(player, raw)
  assert.equal(committed.length, 0)
  find('button', 'Cancel').onPress()
  assert.equal(committed.length, 0)
  find('documentInput').onSubmit(player, raw)
  const confirm = find('button', 'Confirm')
  confirm.onPress()
  confirm.onPress()
  assert.deepEqual(committed, [{ owner: player, raw }])
})
test('Templates previews, applies once, gates Begin on this tab and shows live custom settings', () => {
  const { find, settings, session, ui } = trainerView('Templates')
  settings.trooper_speed++
  ui.update(true)
  assert.ok(find('label', 'Active · Normal · 50 · Custom'))
  assert.equal(find('button', 'Apply').disabled, true)
  assert.equal(find('button', 'Begin session'), undefined)
  find('button', 'Hardest').onPress()
  assert.equal(settings.preset, 50)
  assert.equal(find('button', 'Apply').disabled, false)
  find('button', 'Apply').onPress()
  assert.equal(settings.preset, 100)
  assert.ok(find('label', 'Active · Hardest · 100'))
  assert.equal(find('button', 'Apply').disabled, true)
  assert.ok(find('button', 'Begin session'))
  find('button', 'Normal').onPress()
  find('button', 'Hardest').onPress()
  assert.equal(find('button', 'Apply').disabled, true)
  assert.equal(find('button', 'Begin session'), undefined)
  session.phase = 'finished'
  session.reason = 'stopped'
  ui.update(true)
  assert.ok(find('label', 'Finished'))
  find('button', 'Normal').onPress()
  find('button', 'Apply').onPress()
  assert.ok(find('button', 'Train again'))
  find('button', 'Creeps').onPress()
  assert.ok(find('button', 'Train again'))
  find('button', 'Templates').onPress()
  assert.equal(find('button', 'Train again'), undefined)
  find('button', 'Hardest').onPress()
  find('button', 'Reset').onPress()
  assert.equal(settings.preset, 50)
  assert.equal(find('button', 'Apply').disabled, true)
  session.phase = 'running'
  ui.update(true)
  assert.equal(find('button', 'Hardest').disabled, true)
  assert.equal(find('button', 'Apply').disabled, true)
  assert.ok(find('button', 'End session'))
})

test('creep controls follow each spawn switch and speed follows chase mode', () => {
  const { find, settings, ui } = trainerView('Creeps')
  assert.equal(find('label', 'Troopers'), undefined)
  assert.equal(find('label', 'Move speed'), undefined)
  assert.equal(find('label', 'Camp tier'), undefined)
  settings.troopers = true
  ui.update(true)
  assert.ok(find('label', 'Troopers'))
  assert.equal(find('label', 'Move speed'), undefined)
  settings.trooper_active = true
  settings.camps = true
  ui.update(true)
  assert.ok(find('label', 'Move speed'))
  assert.ok(find('label', 'Camp tier'))
  settings.troopers = false
  ui.update(true)
  assert.equal(find('label', 'Move speed'), undefined)
  assert.ok(find('label', 'Camp tier'))
})
function accountService() {
  let read,
    tick,
    local,
    writer,
    timePrefs = reference.settings
  const calls = [],
    gets = [],
    pending = [],
    current = { phase: 'ready' }
  const player = { connection: () => ({ steamId: 76561197960265728n }) }
  const api = vm.createContext({
    persist: {
      get() {
        return read
      },
      getMany(players, type) {
        gets.push(type)
      },
      update(owner, key, change, opts, reply) {
        calls.push(readRecord(Object.fromEntries(Object.entries(change).map(([k, v]) => [k, v.set]))))
        pending.push(reply)
      },
    },
    sequence(fn) {
      tick = fn
    },
    resetTraining() {},
    resetCharacterSession() {},
    session: current,
    applyConfiguration(value) {
      timePrefs = value || reference.settings
    },
    settingsSnapshot() {
      return timePrefs
    },
    attachTrainerDocument(owner, raw, write) {
      writer = write
      local = raw ? JSON.parse(raw) : { ...reference, profiles: [] }
      return local.settings
    },
    saveConfiguration(settings) {
      if (settings === local.settings) return true
      const next = { ...local, settings }
      if (writer(JSON.stringify(next))) {
        local = next
        return true
      }
      return false
    },
    parseTrainerDocument(raw) {
      try {
        return JSON.parse(raw)
      } catch {}
    },
    unavailableLibrary() {
      return false
    },
    packTrainerDocument,
    readRecord,
    recordParts,
    recordUpdate,
  })
  vm.runInContext(
    stripTypeScriptTypes(
      file('native/storage.ts')
        .replace(/^import .*$/gm, '')
        .replace(/^export /gm, ''),
    ),
    api,
  )
  return {
    api,
    calls,
    gets,
    current,
    player,
    login() {
      read = { state: 'loading' }
      api.openNativeStorage(player)
    },
    loaded(doc = reference) {
      read = { state: 'loaded', record: asRecord(recordParts(packTrainerDocument(doc))) }
    },
    poll(i = 1) {
      return tick(i)
    },
    receipt(ok) {
      pending.shift()(ok ? {} : undefined, ok ? undefined : 'failure')
    },
    edit(s) {
      timePrefs = s
      return api.saveConfiguration(s)
    },
    get settings() {
      return timePrefs
    },
    get library() {
      return local.profiles
    },
  }
}

test('delayed account reads never overwrite a temporary session or the existing library on recovery', () => {
  const s = accountService()
  s.login()
  assert.equal(s.poll(), 0.15)
  s.poll(81)
  assert.equal(s.api.nativeStorageLoading(), false)
  assert.equal(s.api.nativeLibraryStatus().ready, false)
  const temporary = reference.settings + ',timer=557'
  assert.equal(s.edit(temporary), false)
  s.api.retryNativeSave()
  assert.equal(s.gets.length, 1)
  assert.equal(s.poll(), 0.15)
  s.loaded()
  s.poll(2)
  assert.equal(s.settings, temporary)
  assert.equal(s.calls.length, 0)
  assert.equal(JSON.stringify(s.library), JSON.stringify(reference.profiles))
  s.api.retryNativeSave()
  assert.equal(JSON.parse(s.calls[0]).settings, temporary)
  assert.deepEqual(JSON.parse(s.calls[0]).profiles, reference.profiles)
})
test('cloud updates serialize and retry the latest snapshot, and old account acknowledgements are ignored', () => {
  const s = accountService()
  s.login()
  s.loaded()
  s.poll()
  s.edit(reference.settings + ',timer=700')
  s.edit(reference.settings + ',timer=701')
  s.edit(reference.settings + ',timer=702')
  assert.equal(s.calls.length, 1)
  s.receipt(true)
  assert.equal(s.calls.length, 2)
  assert.equal(JSON.parse(s.calls[1]).settings, reference.settings + ',timer=702')
  s.receipt(false)
  assert.equal(s.api.nativeLibraryStatus().retry, true)
  s.api.retryNativeSave()
  assert.equal(s.calls[1], s.calls[2])
  s.api.closeNativeStorage()
  s.login()
  s.receipt(true)
  assert.equal(s.api.nativeStorageLoading(), true)
  s.loaded()
  s.poll()
  assert.equal(s.settings, reference.settings)
})
test('cloud import changes live gameplay only after acknowledgement; an ambiguous failure requires an account read', () => {
  const s = accountService()
  s.login()
  s.loaded()
  s.poll()
  const changed = JSON.stringify({ ...reference, settings: reference.settings + ',timer=200' }),
    replies = []
  s.api.importNativeDocument(s.player, changed, (msg, ok) => replies.push(ok))
  assert.equal(s.api.nativeStorageLoading(), true)
  assert.equal(s.settings, reference.settings)
  s.receipt(false)
  assert.deepEqual(replies, [false])
  assert.equal(s.settings, reference.settings)
  assert.equal(s.api.nativeLibraryStatus().ready, false)
  s.api.retryNativeSave()
  assert.equal(s.poll(), 0.15)
  s.loaded()
  s.poll()
  s.api.importNativeDocument(s.player, changed, (msg, ok) => replies.push(ok))
  s.receipt(true)
  assert.deepEqual(replies, [false, true])
  assert.equal(s.settings, reference.settings + ',timer=200')
})
