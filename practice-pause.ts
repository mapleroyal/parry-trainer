// Deadlock's frame clock keeps running while its match is paused. Trainer deadlines
// use active simulation time, while engine fields retain their native timestamps.
import { findEntities, pause, readField } from 'modlock'

let gameRules = 0, frameTime = 0, pausedSeconds = 0
let manual = false, escapeUntil = 0, owned = false, external = false, paused = false, wasPaused = false
export const trainingPaused = () => paused
export const canResumeTraining = () => manual && !external
export const nativeFrameTime = () => frameTime

function sync(): void {
  gameRules ||= findEntities('citadel_gamerules')[0] ?? 0
  let server = !!gameRules && readField(gameRules, 'CCitadelGameRules', 'm_bServerPaused', 'bool') === true
  const match = !!gameRules && readField(gameRules, 'CCitadelGameRules', 'm_bGamePaused', 'bool') === true
  const requested = manual || frameTime < escapeUntil
  // Never release a pause owned by the native pause key or another host feature.
  if (requested && !server && !match) {
    if (pause(true)) owned = server = true
  } else if (!requested && owned) {
    if (!server || pause(false)) owned = server = false
  }
  external = match || (server && !owned)
  paused = requested || server || match
}

export function setTrainerPause(on: boolean): void {
  manual = on
  sync()
}

export function setEscapePause(open: boolean): void {
  // Renew while Escape is open; a HUD reload or dropped close cannot strand the game.
  escapeUntil = open ? frameTime + 1.6 : 0
  sync()
}

export function clearTrainingPause(): void {
  manual = false
  escapeUntil = 0
  sync()
}

export function resetPauseWorld(): void {
  clearTrainingPause()
  gameRules = 0
  paused = wasPaused = external = false
  frameTime = pausedSeconds = 0
}

export function tickTrainingClock(frame: number): number {
  const delta = Math.max(0, frame - frameTime)
  frameTime = frame
  sync()
  if (paused || wasPaused) pausedSeconds += delta
  wasPaused = paused
  return frame - pausedSeconds
}
