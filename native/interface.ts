import { followAction, followOverlay, heroes, hideHud, jsx, show, type ActionPhase, type Child, type DocumentFailure, type HudPart, type Overlay, type Player } from 'modlock'
import { characterAction, characterChanging, characterFields } from '../character'
import { beginTraining, simulationTime, stopTraining, waveSettings } from '../gameplay'
import { presetValues } from '../difficulty-settings.js'
import { meleeRange } from '../melee-range.js'
import { clearRangePreview, setRangePreview } from '../range-preview'
import { handleResultAudio } from '../result-audio'
import { scoreFields } from '../score-snapshot'
import { parseLimit, session } from '../session'
import { changeSetting, resetSettings, settingsSnapshot, trainerSetting } from '../trainer-settings'
import { exportTrainerData, profiles, validProfileName } from '../trainer-store'
import { soulStats } from '../waves'
import { backupProblem, importNativeDocument, nativeBackupAvailable, nativeLibraryStatus, nativeStorageLoading, retryNativeSave } from './storage'
import { button, clock, closeButton, column, heading, note, palette, row, text } from './ui'
import { arenaHud, scorecard } from './score-view'

const pages = ['Session', 'My hero', 'Opponents', 'Creeps', 'Saved', 'Templates', 'Score'] as const
const libraries = ['Drills', 'Hero builds', 'Backups'] as const
const heroNames = ['Random', ...heroes.map(hero => hero.title)]
const heroKeys = ['random', ...heroes.map(hero => hero.name)]

const menuStyle = { width: 850, horizontalAlign: 'center', verticalAlign: 'center' } as const
const plate = { width: '100%', background: palette.plate, borderColor: palette.border,
  borderWidth: 1, borderRadius: 6, padding: 20 } as const
const half = { width: 392, margin: [0, 12, 0, 0] } as const
// The trainer's arena has no top bar, minimap, Broker, objectives or kill feed,
// plays its own level, and keeps the Sandbox's tools, notices, hints and
// ability unlock reminders out of view.
const hiddenHud: HudPart[] = ['topBar', 'minimap', 'brokerCountdown', 'levelUp', 'killFeed', 'objectives', 'hints',
  'offscreenAttackers', 'damagedTarget', 'damageReport', 'testingTools', 'playtestNotice', 'shopPrompt', 'flexSlotNotice',
  'abilityReminders']
// These stock overlays cover the arena HUD; the shop covers the settings menu too.
const coveringOverlays: Overlay[] = ['shop', 'builds', 'itemDraft']
// A range's handles are the min, favored and max settings, in that order.
const rangeHandles = ['min', 'favored', 'max'] as const

/** TrainerInterface projects one trainee's live practice and library into typed nodes. */
/** importFailure says why a pasted backup did not arrive; a cancel needs no message. */
function importFailure(failure?: DocumentFailure): string | undefined {
  switch (failure) {
    case 'cancelled': return undefined
    case 'tooLarge': return 'That backup is too large to import.'
    case 'expired': return 'The backup took too long to arrive. Paste it again.'
    default: return 'The backup did not arrive. Paste it again.'
  }
}

export class TrainerInterface {
  draining = false
  private page: typeof pages[number] = 'Session'
  private library: typeof libraries[number] = 'Drills'
  private template?: number
  private savedName = ''
  private savedKind = 0
  private draft = new Map<string, string>()
  private backupText = ''
  private confirmation?: { label: string; apply: () => void }
  private message = ''
  private lastResult = -1
  private resultAt = -Infinity
  private recap = 0
  private next = -Infinity
  private drawn = ''
  private redraw = 0
  private previewRequest = 0
  private hud = ''
  /** rings is the melee ring the player is looking at: one held handle, every ring, or none. */
  private rings?: typeof rangeHandles[number] | 'inspect'
  /** dragged is the melee range's min, favored and max while a handle is dragged, before it is stored. */
  private dragged?: number[]
  /** overlay is the stock overlay that holds the player's input, or 'none'. */
  private overlay: Overlay = 'none'

  readonly player: Player

  constructor(player: Player) {
    this.player = player
    // Holding Extra Info between sessions shows the melee distance rings.
    followAction(player, 'extraInfo', (_, phase) => this.showRings('inspect', phase))
    followOverlay(player, (_, overlay) => {
      this.overlay = overlay
      this.refresh()
    })
  }

  /** showRings follows one hold that shows the melee rings, until it ends. */
  private showRings(rings: typeof rangeHandles[number] | 'inspect', phase: ActionPhase): void {
    if (phase === 'pressed') this.rings = rings
    else if (this.rings === rings) {
      this.rings = undefined
      this.dragged = undefined
      clearRangePreview()
    }
  }

  /** previewRings draws the held rings at the dragged values, or at the stored settings. */
  private previewRings(now: number): void {
    if (!this.rings) return
    const [min, favored, max] = this.dragged ?? []
    const bounds = this.dragged ? [min, max, max > min ? Math.round((favored - min) * 100 / (max - min)) : 0]
      : [trainerSetting('melee_min'), trainerSetting('melee_max'), trainerSetting('melee_bias')]
    setRangePreview(`${this.rings} ${bounds.map(value => Math.round(Number(value))).join(' ')}`, now)
  }

  /** update reads the clock and scores after gameplay and redraws only on a visible change. */
  update(force = false): void {
    const now = simulationTime()
    if (!force && now < this.next) return
    this.next = now + 0.1
    // A held preview refreshes its rings, which clear themselves if the holds end unseen.
    this.previewRings(now)
    this.hideHud()
    const score = scoreFields(session, soulStats(), now, '')
    const storage = nativeLibraryStatus()
    const hero = this.player.pawn()
    const profile = this.page === 'Saved' ? characterFields(hero?.hero) : {}

    // Announce one natural finish, then ask the local renderer to open the recap.
    if (session.phase === 'finished' && session.reason !== 'stopped' && session.runId !== this.lastResult) {
      this.lastResult = session.runId
      this.resultAt = now
      handleResultAudio(this.player, session.reason === 'time' || session.reason === 'goal' ? 'win' : 'lose')
    }
    if (session.phase !== 'finished') this.resultAt = -Infinity
    const banner = now < this.resultAt + 1.9
    if (!banner && this.resultAt > -Infinity && this.recap !== this.lastResult) this.recap = this.lastResult
    const key = JSON.stringify([score, storage, profile, settingsSnapshot(), hero?.hero, !!hero?.health,
      this.draining, this.redraw, banner, this.recap, this.overlay])
    if (!force && key === this.drawn) return
    this.drawn = key
    const views: Child[] = []
    if (!coveringOverlays.includes(this.overlay)) views.push(arenaHud(score, {
      draining: this.draining, banner, dead: !hero?.health,
      timer: trainerSetting('limit_mode') === 'timer' ? Number(trainerSetting('timer')) : 0,
      penalties: ['penalty_hit', 'penalty_unparried', 'penalty_whiff'].some(key => Boolean(trainerSetting(key))),
    }))
    if (this.overlay !== 'shop') views.push(this.settingsMenu(storage))
    views.push(this.recapMenu(score))
    show(this.player, views)
  }

  /**
   * hideHud hides the stock HUD the arena replaces: the stun labels over
   * opponents unless their stun effects are on, the unit markers while no
   * troopers or camps spawn, and the game's own cast-failed notice while the
   * drain warning takes its place.
   */
  private hideHud(): void {
    const parts = [...hiddenHud]
    if (!trainerSetting('parried')) parts.push('statusIndicators')
    if (!waveSettings.troopers && !waveSettings.camps) parts.push('unitMarkers')
    if (this.draining) parts.push('castFailed')
    const key = parts.join()
    if (key === this.hud) return
    this.hud = key
    hideHud(this.player, parts)
  }

  private refresh(): void {
    this.redraw++
    this.update(true)
  }

  private get active(): boolean { return session.phase === 'countdown' || session.phase === 'running' }
  private get locked(): boolean { return characterChanging() || nativeStorageLoading() }

  private change(key: string, value: string): void {
    if (this.locked) return
    this.message = changeSetting(key, value) ? '' : 'That setting cannot change right now.'
    this.refresh()
  }

  private settingsMenu(storage: ReturnType<typeof nativeLibraryStatus>): Child {
    const actions = row([
      button('Reset', () => { if (!this.locked) { resetSettings(); this.draft.clear(); this.template = undefined; this.refresh() } }, { disabled: this.locked }),
      closeButton(this.active ? 'Resume' : 'Close'),
      button(this.active ? session.phase === 'countdown' ? 'Cancel countdown' : 'End session' : 'Begin session', () => this.beginOrEnd(),
        { primary: true, disabled: !this.active && (this.locked || !(this.player.pawn()?.health)) }),
    ], { horizontalAlign: 'right', margin: [12, 0, 0] })
    const tabs = row(pages.map(page => button(page, () => {
      if (page !== this.page) this.template = undefined
      this.page = page
      this.confirmation = undefined
      this.message = ''
      this.refresh()
    }, { selected: this.page === page })))
    const body = this.confirmation ? this.confirm() : this.pageBody(storage)
    return jsx('menu', { mode: this.active ? 'hold' : 'toggle', openRequest: this.previewRequest, style: menuStyle,
      children: column([tabs, body, storage.message && note(storage.message, palette.warning),
        storage.retry && button('Retry account storage', () => { retryNativeSave(); this.refresh() }),
        this.message && note(this.message, palette.warning), actions], plate) }, 'trainer-menu')
  }

  private pageBody(storage: ReturnType<typeof nativeLibraryStatus>): Child {
    switch (this.page) {
      case 'Session': return this.practiceSettings()
      case 'My hero': return this.heroSettings()
      case 'Opponents': return this.opponents()
      case 'Creeps': return this.creeps()
      case 'Templates': return this.templates()
      case 'Saved': return this.saved(storage)
      case 'Score': return scorecard(scoreFields(session, soulStats(), simulationTime(), ''))
    }
  }

  private beginOrEnd(): void {
    if (this.active) { stopTraining(); this.refresh(); return }
    if (this.locked) return
    const mode = trainerSetting('limit_mode')
    const fields = mode === 'timer' ? ['timer'] : mode === 'goal' ? ['parries', 'souls'] : []
    for (const field of fields) {
      if (this.draft.has(field) && !this.commitNumber(field)) return
    }
    if (trainerSetting('fail_on_hits') && !this.commitNumber('hit_limit')) return
    const limit = parseLimit([mode, ...fields.map(trainerSetting)].join(' '))
    if (!limit) this.message = 'Enter a positive time or at least one goal.'
    else if (limit.mode === 'goal' && limit.souls > 0 && !waveSettings.troopers && !waveSettings.camps) {
      this.page = 'Creeps'
      this.message = 'Enable troopers or camps before starting a soul goal.'
    } else this.message = beginTraining(limit) ? '' : 'Wait for your hero to spawn, then begin again.'
    this.refresh()
  }

  private numeric(key: string, label: string): Child {
    const current = String(trainerSetting(key))
    const value = this.draft.get(key) ?? (key === 'timer' ? clock(Number(current)) : current)
    return row([text(label, { width: 150 }), jsx('entry', {
      value, maxLength: 9, style: { width: 96, height: 34, color: palette.ink, background: palette.row, padding: 5 },
      onChange: (_: Player, next: string) => { this.draft.set(key, next) },
    }, key), button('Set', () => { this.commitNumber(key); this.refresh() }, { key: `set-${key}` })], { margin: [5, 0] }, key)
  }

  private commitNumber(key: string): boolean {
    let value = this.draft.get(key)?.trim()
    if (value === undefined) return true
    if (key === 'timer') {
      const time = /^(\d{1,4}):([0-5]\d)$/.exec(value)
      if (time) value = String(Number(time[1]) * 60 + Number(time[2]))
    }
    if (!changeSetting(key, value)) { this.message = `Enter a valid ${key === 'timer' ? 'duration (m:ss)' : 'whole number'}.`; this.refresh(); return false }
    this.draft.delete(key)
    this.message = ''
    return true
  }

  private toggle(key: string, label: string): Child {
    return jsx('toggle', { on: Boolean(trainerSetting(key)), children: label, onChange: (_: Player, value: boolean) => this.change(key, value ? '1' : '0'),
      style: { width: '100%', minHeight: 30, fontSize: 17, color: palette.ink, margin: [3, 0] } }, key)
  }

  private slider(key: string, label: string, minimum: number, maximum: number, display?: string): Child {
    const value = Number(trainerSetting(key))
    return this.numberSlider(key, label, value, minimum, maximum, display ?? String(value), next => this.change(key, String(next)))
  }

  private numberSlider(key: string, label: string, value: number, min: number, max: number, display: string, set: (value: number) => void): Child {
    return row([text(label, { width: 110, fontSize: 17 }), jsx('slider', { value, min, max, step: 1,
      disabled: min >= max, style: { width: 175, height: 30, margin: [0, 8, 0, 0] },
      onChange: (_: Player, next: number) => set(Math.round(next)),
    }, `${key}-slider`), text(display, { fontSize: 16, color: palette.green })], { margin: [2, 0] }, key)
  }

  private practiceSettings(): Child {
    const mode = trainerSetting('limit_mode')
    const finish = column([heading('Finish condition'), row([['none', 'Unlimited'], ['timer', 'Timer'], ['goal', 'Goals']].map(([key, label]) =>
      button(label, () => this.change('limit_mode', key), { selected: key === mode }))),
      mode === 'timer' && this.numeric('timer', 'Duration (m:ss)'),
      mode === 'goal' && [this.numeric('parries', 'Parry goal'), this.numeric('souls', 'Soul goal'), note('Set a goal to 0 to leave it out.')],
    ], half)
    const losses = column([heading('Loss conditions'), this.toggle('fail_on_death', 'Lose on death'),
      this.toggle('fail_on_hits', 'Heavy melee hit limit'), Boolean(trainerSetting('fail_on_hits')) && this.numeric('hit_limit', 'Maximum hits'),
      heading('Soul penalties'), this.toggle('penalty_hit', 'Heavy melee hits you'),
      this.toggle('penalty_unparried', 'Heavy goes unparried'), this.toggle('penalty_whiff', 'Parry catches nothing'),
      note('Each enabled penalty costs one secured soul. Penalties stack.')], half)
    return row([finish, losses], { verticalAlign: 'top' })
  }

  private heroSettings(): Child {
    return column([heading('My hero'), note('Use Escape → Swap Hero to choose a different hero.'),
      this.toggle('cooldown', 'Use normal ability cooldowns'), this.toggle('stamina', 'Fast stamina regeneration'),
      this.toggle('death', 'Enemy attacks can kill'), this.toggle('idle_drain', 'Standing still drains health'),
      Boolean(trainerSetting('idle_drain')) && this.slider('idle_rate', 'Drain rate', 15, 50, `${trainerSetting('idle_rate')}% max HP/s`),
      button('Set hero to max level', () => this.maxLevel(), { disabled: this.locked }),
    ], half)
  }

  private maxLevel(): void {
    const pawn = this.player.pawn()
    if (!pawn || this.locked) return
    this.message = this.player.restoreHero({ position: pawn.position, facing: pawn.eyeAngles, fresh: true, level: 36 }) ? '' : 'The game did not accept the level change.'
    this.refresh()
  }

  private pickHero(key: string, label: string): Child {
    return row([text(label, { width: 110 }), jsx('dropdown', { options: heroNames,
      selected: Math.max(0, heroKeys.indexOf(String(trainerSetting(key)))), style: { width: 200, height: 34 },
      onChange: (_: Player, index: number) => { if (heroKeys[index]) this.change(key, heroKeys[index]) },
    }, key)], { margin: [4, 0] }, key)
  }

  /**
   * range draws a minimum, favored and maximum setting as one track with three
   * handles. The favored setting is stored as its place between the bounds.
   */
  private range(prefix: 'melee' | 'interval', format: (v: number) => string): Child[] {
    const min = Number(trainerSetting(`${prefix}_min`)), max = Number(trainerSetting(`${prefix}_max`))
    const bias = Number(trainerSetting(`${prefix}_bias`))
    const favored = meleeRange.favored(min, max, bias)
    const values = [min, favored, max]
    return [jsx('range', {
      handles: rangeHandles.map((name, index) => ({ name, value: values[index] })), min: 0, max: 100, step: 1,
      disabled: this.locked, style: { width: '100%', height: 34, margin: [4, 0] },
      onChange: (_: Player, [low, middle, high]: number[]) => this.changeRange(prefix, low, middle, high),
      onHold: prefix === 'melee' ? (_: Player, handle: string, phase: ActionPhase) => {
        const ring = rangeHandles.find(name => name === handle)
        if (ring) this.showRings(ring, phase)
      } : undefined,
      // The rings follow a dragged melee handle before the release stores it.
      onMove: prefix === 'melee' ? (_: Player, values: number[]) => {
        this.dragged = values
        this.previewRings(simulationTime())
      } : undefined,
    }, `${prefix}-range`), row(rangeHandles.map((name, index) => column([note(['Minimum', 'Favored', 'Maximum'][index]),
      text(format(values[index]), { color: palette.green, fontSize: 17 })], { width: '33%' }, name)), {}, `${prefix}-values`)]
  }

  /** changeRange stores a range's three handles, moving the bound that makes room first. */
  private changeRange(prefix: 'melee' | 'interval', low: number, middle: number, high: number): void {
    if (this.locked) return
    const bounds: [string, number][] = [[`${prefix}_min`, low], [`${prefix}_max`, high]]
    // A setting's bounds clamp to each other, so a range moved past the old maximum sets it first.
    if (low > Number(trainerSetting(`${prefix}_max`))) bounds.reverse()
    const stored = bounds.every(([key, value]) => changeSetting(key, String(Math.round(value))))
    if (stored && high > low) changeSetting(`${prefix}_bias`, String(Math.round((middle - low) * 100 / (high - low))))
    this.message = stored ? '' : 'That setting cannot change right now.'
    this.refresh()
  }

  private opponents(): Child {
    return row([column([heading('Attackers'), this.pickHero('hero1', 'Opponent 1'),
      this.toggle('second', 'Second opponent'), Boolean(trainerSetting('second')) && this.pickHero('hero2', 'Opponent 2'),
      heading('Melee cues'), this.toggle('effects', 'Lunge trail and hand flash'),
      this.toggle('parried', 'Show opponent stun effects')], half),
    column([heading('Melee distance'), ...this.range('melee', value => meleeRange.formatUnits(meleeRange.units(value))),
      note('Hold Extra Info, or drag a handle, to see the distance rings.'),
      heading('Time between attacks'), ...this.range('interval', meleeRange.formatSeconds)], half),
    ], { verticalAlign: 'top' })
  }

  private creeps(): Child {
    return row([column([heading('Lane troopers'), this.toggle('troopers', 'Spawn lane troopers'),
      this.slider('trooper_count', 'Troopers', 1, 4), this.toggle('trooper_active', 'Chase and attack'),
      this.slider('trooper_speed', 'Move speed', 10, 100, `${trainerSetting('trooper_speed')}%`)], half),
    column([heading('Neutral camps'), this.toggle('camps', 'Spawn neutral camps'), this.slider('camp_tier', 'Camp tier', 1, 3),
      this.toggle('camp_reactive', 'Fight back when attacked'), note('Parry while securing or denying souls.')], half),
    ], { verticalAlign: 'top' })
  }

  private templates(): Child {
    const chosen = this.template ?? Number(trainerSetting('preset'))
    const preview = presetValues(chosen)
    const label = chosen === 0 ? 'Easiest' : chosen === 50 ? 'Normal' : chosen === 100 ? 'Hardest' : chosen < 50 ? 'Easier' : 'Harder'
    return column([heading('Training templates'), this.numberSlider('template', 'Difficulty', chosen, 0, 100, label, next => {
      this.template = next
      this.refresh()
    }), note('Preview a template before replacing your settings.'),
      note(`Melee every ${meleeRange.formatSeconds(preview.interval_min)} to ${meleeRange.formatSeconds(preview.interval_max)}`),
      note(`${preview.second ? 2 : 1} attacker${preview.second ? 's' : ''} · ${preview.troopers ? `${preview.trooper_count} troopers` : 'No troopers'} · ${preview.camps ? `Tier ${preview.camp_tier} camp` : 'No camps'}`),
      note(`${preview.fail_on_death ? 'Death ends a run' : 'Respawn on death'} · ${preview.fail_on_hits ? `Lose after ${preview.hit_limit} heavy hits` : 'No heavy hit limit'}`),
      row([0, 25, 50, 75, 100].map((value, index) => button(['Easiest', 'Easier', 'Normal', 'Harder', 'Hardest'][index], () => { this.template = value; this.refresh() }, { selected: value === chosen }))),
      button('Apply template', () => this.ask('Replace your current trainer settings?', () => {
        this.draft.clear()
        this.change('preset', String(chosen))
      }), { primary: true, disabled: this.active || this.locked }),
    ])
  }

  private ask(label: string, apply: () => void): void {
    this.confirmation = { label, apply }
    this.refresh()
  }

  private confirm(): Child {
    const pending = this.confirmation!
    return column([heading(pending.label), row([
      button('Cancel', () => { this.confirmation = undefined; this.refresh() }),
      button('Confirm', () => {
        if (this.confirmation !== pending) return
        this.confirmation = undefined
        pending.apply()
        this.refresh()
      }, { primary: true, disabled: this.locked }),
    ])], { padding: [18, 0] })
  }

  private profile(args: string): void {
    const storage = nativeLibraryStatus()
    if (!storage.ready || storage.busy || this.locked) return
    characterAction(this.player, args)
    this.refresh()
  }

  private saved(storage: ReturnType<typeof nativeLibraryStatus>): Child {
    const nav = row(libraries.map(library => button(library, () => {
      this.library = library
      this.savedName = ''
      this.savedKind = 0
      this.message = ''
      this.refresh()
    }, { selected: this.library === library })))
    if (this.library === 'Backups') return column([nav, this.backups()])
    const drills = this.library === 'Drills'
    const { hero, feedback } = characterFields(this.player.pawn()?.hero)
    const available = storage.ready && !storage.busy && !this.locked
    const entries = storage.ready ? profiles().filter(profile => Boolean(profile.settings) === drills) : []
    const options = drills ? ['Drill only', 'Include current hero build'] : ['Inventory and abilities', 'Inventory only', 'Abilities only']
    return column([nav, heading(this.library), feedback && note(feedback),
      available && row([jsx('entry', { maxLength: 40, value: this.savedName, placeholder: 'Name',
        style: { width: 220, height: 36, color: palette.ink, background: palette.row, padding: 5 },
        onChange: (_: Player, value: string) => { this.savedName = value },
      }, 'library-name'), jsx('dropdown', { options, selected: this.savedKind, style: { width: 250, height: 36, margin: [0, 8] },
        onChange: (_: Player, value: number) => { this.savedKind = value; this.refresh() },
      }, 'library-kind'), button(drills ? 'Save drill' : 'Save build', () => {
        const name = this.savedName.trim(), kind = drills ? ['drill', 'drill-build'][this.savedKind] : ['build', 'items', 'skills'][this.savedKind]
        if (!validProfileName(name)) { this.message = 'Enter a name of 1–40 characters.'; this.refresh(); return }
        if (!kind || (kind !== 'drill' && !hero)) return
        this.profile(`save ${kind}${kind === 'drill' ? '' : ':' + hero} ${encodeURIComponent(name)}`)
      }, { primary: true })]),
      storage.ready && !entries.length && note(drills ? 'No saved drills yet.' : 'No saved hero builds yet.'),
      column(entries.map(entry => {
        const matching = !entry.loadout || entry.loadout.hero === hero
        return column([text(entry.name, { bold: true }), row([
          button(drills ? entry.loadout ? 'Load with build' : 'Load drill' : 'Load build', () => this.profile(`apply ${entry.id}`), { disabled: !available || this.active }),
          entry.settings && entry.loadout && button('Load drill only', () => this.profile(`drill-only ${entry.id}`), { disabled: !available || this.active }),
          button('Rename', () => {
            const name = this.savedName.trim()
            if (!validProfileName(name)) { this.message = 'Enter the new name above, then choose Rename.'; this.refresh(); return }
            this.profile(`rename ${entry.id} ${encodeURIComponent(name)}`)
          }, { disabled: !available }),
          (matching || entry.settings) && button(matching ? 'Overwrite' : 'Overwrite drill only', () =>
            this.ask(`Overwrite “${entry.name}”?`, () => this.profile(`${matching ? 'overwrite' : 'overwrite-drill-only'} ${entry.id}`)), { disabled: !available }),
          button('Delete', () => this.ask(`Delete “${entry.name}”?`, () => this.profile(`delete ${entry.id}`)), { disabled: !available }),
        ])], { padding: [6, 0] }, String(entry.id))
      }), { width: '100%', maxHeight: 270, overflowY: 'scroll' }),
    ])
  }

  private backups(): Child {
    return column([heading('Whole-trainer backup'), note('Copy an export into a file, or paste a backup to replace your settings, drills and builds.'),
      button('Export backup', () => {
        if (!nativeBackupAvailable(this.player, false)) return
        this.backupText = exportTrainerData(settingsSnapshot())
        this.refresh()
      }, { disabled: !nativeBackupAvailable(this.player, false) }),
      this.backupText && jsx('documentOutput', { text: this.backupText, style: { width: '100%', height: 112, fontSize: 16 } }, 'export'),
      this.active ? note('End the session before importing a backup.') : jsx('documentInput', {
        placeholder: 'Paste your trainer backup here', submitLabel: 'Review import',
        disabled: !nativeBackupAvailable(this.player, true), style: { width: '100%', flow: 'down', margin: [7, 0] },
        onSubmit: (player: Player, raw: string) => {
          if (this.confirmation || player.slot !== this.player.slot || this.page !== 'Saved' || this.library !== 'Backups' || this.active || !nativeBackupAvailable(player, true)) return
          const problem = backupProblem(raw)
          if (problem) { this.message = problem; this.refresh(); return }
          this.ask('Replace your settings, drills and hero builds?', () => {
            if (!this.active) importNativeDocument(this.player, raw, message => { this.message = message; this.refresh() })
          })
        },
        onFailure: (player: Player, failure?: DocumentFailure) => {
          const message = importFailure(failure)
          if (player.slot !== this.player.slot || !message) return
          this.message = message
          this.refresh()
        },
      }, 'import'),
    ])
  }

  private recapMenu(score: ReturnType<typeof scoreFields>): Child {
    if (!this.recap || session.phase !== 'finished' || session.reason === 'stopped' || this.recap !== session.runId) return null
    return jsx('menu', { mode: 'manual', openRequest: this.recap, style: menuStyle,
      children: column([scorecard(score), row([jsx('layout', { src: 'key.xml', style: { margin: [0, 12, 0, 0] } }, 'key'),
        closeButton()], { horizontalAlign: 'right' })], plate),
    }, 'trainer-recap')
  }

  /** preview selects an actual trainer page in the disposable probe build. */
  preview(page: typeof pages[number], library?: typeof libraries[number]): void {
    this.page = page
    if (library) this.library = library
    this.previewRequest++
    this.refresh()
  }
}
