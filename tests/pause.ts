// A real lane NPC must stop its native movement as well as trainer steering.
import { addBot, entityPosition, findEntities, killEntity, log, onDamaged, onFrame, onModifierEvent, pause, serverCommand, vector,
  type Player, type Vector } from 'modlock'
import { beginTraining, simulationTime, stopTraining, testSubject, waveSettings } from '../gameplay'
import { canResumeTraining, setEscapePause, setTrainerPause, trainingPaused } from '../practice-pause'
import { session } from '../session'
import { stationaryDrain } from '../stationary-drain'
import { soulStats } from '../waves'

export default function register(): void {
  let movedAfterResume = false
  let player: Player | undefined, start = -1, stage = 0, changed = 0, held = 0, done = false
  let npc = 0, hits = 0, position: Vector | undefined, bullets = 0, heldBullets = 0, heldHits = 0
  function finish(ok: boolean, detail: string): void {
    done = true
    stopTraining()
    pause(false)
    log('PARRY TRAINER PROBE ' + (ok ? 'PASS' : 'FAIL'), 'pause', detail)
    serverCommand('quit')
  }
  onDamaged(e => { if (e.attacker === npc && e.victim === player?.pawn()?.entity && e.healthLost > 0) hits++ })
  onModifierEvent('MODIFIER_EVENT_BULLET_CREATED', e => { if (e.caster === npc) bullets++ })
  onFrame(({ timeSeconds: frame }) => {
    if (done) return
    if (start < 0) start = frame
    if (frame - start > 36) { finish(false, 'timeout stage ' + stage); return }
    if (!player) {
      player = addBot({ team: 2, hero: 'hero_wraith', name: 'Pause trainee' })
      if (player) testSubject(player, undefined, false)
      return
    }
    if (!player.pawn()?.hero) return
    const now = simulationTime(), at = npc ? entityPosition(npc)?.position : undefined
    if (stage === 0 && frame - start > 1) {
      stationaryDrain.enabled = false
      waveSettings.troopers = waveSettings.trooperActive = true
      if (!beginTraining({mode:'timer',value:24})) return
      setEscapePause(true)
      changed = frame
      held = now
      stage++
    } else if (stage === 1) {
      setEscapePause(true)
      if (!trainingPaused() || session.phase !== 'countdown' || now !== held) { finish(false, 'Escape countdown advanced'); return }
      if (frame - changed < 2.1) return
      setTrainerPause(true)
      setEscapePause(false)
      if (!canResumeTraining() || !trainingPaused()) { finish(false, 'Escape released manual pause'); return }
      setTrainerPause(false)
      stage++
    } else if (stage === 2 && session.phase === 'running') {
      npc = findEntities('npc_trooper')[0] ?? 0
      if (!npc || !at) return
      position = at
      stage++
    } else if (stage === 3 && at && position && vector.distance(at, position) > 48) {
      if (!pause(true)) { finish(false, 'external server pause refused'); return }
      held = now; changed = frame; position = at; heldBullets = bullets; heldHits = hits
      stage++
    } else if (stage === 4 && at && position) {
      if (frame - changed < 2.1) return
      const drift = vector.distance(at, position)
      if (!trainingPaused() || canResumeTraining() || now !== held || drift > 12 || bullets !== heldBullets || hits !== heldHits) {
        finish(false, 'external pause drift=' + drift + ' elapsed=' + (now - held) + ' bullets=' + (bullets - heldBullets)); return
      }
      setEscapePause(true)
      setEscapePause(false)
      if (!trainingPaused()) { finish(false, 'Escape released external pause'); return }
      pause(false)
      stage++
    } else if (stage === 5 && at && position) {
      if (!movedAfterResume) {
        if (vector.distance(at, position) < 32 || now - held < 0.3) return
        movedAfterResume = true
        player.teleport({ ...at, x: at.x - 220, z: 5 }, vector.level(0))
      }
      if (!hits) return
      setEscapePause(true)
      held = now; changed = frame; position = at; heldBullets = bullets; heldHits = hits
      stage++
    } else if (stage === 6 && at && position) {
      setEscapePause(true)
      if (frame - changed < 2.1) return
      if (!trainingPaused() || now !== held || vector.distance(at, position) > 12 || heldBullets !== bullets || hits !== heldHits) {
        finish(false, 'Escape drift=' + vector.distance(at, position) + ' elapsed=' + (now - held)); return
      }
      changed = frame
      stage++
    } else if (stage === 7 && frame - changed > 2.2) {
      // No more Escape keepalives: an unloaded HUD cannot leave the server paused.
      if (trainingPaused() || now <= held) { finish(false, 'stale Escape lease did not resume'); return }
      // The soul's launch/deadline use engine time, which now differs from drill time.
      if (!killEntity({ victim: npc, attacker: player.pawn()!.entity })) { finish(false, 'post-resume kill failed'); return }
      if (!findEntities('item_xp').length) { finish(false, 'missing native soul after resume'); return }
      stage++
    } else if (stage === 8 && soulStats().troopers.missed === 1) {
      if (soulStats().troopers.kills !== 1) { finish(false, 'post-resume kill/soul was not matched'); return }
      setTrainerPause(true)
      stopTraining()
      finish(!trainingPaused() && session.reason === 'stopped' && !canResumeTraining(),
        'countdown, timer, pursuit and attacking lane NPC held across native and Escape pauses; resume, native soul attribution and stop restored simulation')
    }
  })
}
