import { hideHud, onFrame, show, type Player } from 'modlock'
import { resetCharacterSession } from '../character'
import { useDrainRoute } from '../drain-warning'
import { activeTrainee, startGameplay } from '../gameplay'
import { trainerSetting } from '../trainer-settings'
import { TrainerInterface } from './interface'
import { closeNativeStorage, openNativeStorage } from './storage'

let view: TrainerInterface | undefined
let stunNotices: boolean | undefined

function updateStockHud(player: Player): void {
  const shown = Boolean(trainerSetting('parried'))
  if (shown === stunNotices) return
  stunNotices = shown
  const parts = ['topBar', 'minimap', 'brokerCountdown', 'levelUp'] as const
  hideHud(player, shown ? parts : [...parts, 'stunNotices'])
}

useDrainRoute((_, visible) => {
  if (!view) return false
  view.draining = visible
  return true
})

startGameplay('stock', {
  joined({ player }) {
    resetCharacterSession()
    openNativeStorage(player)
    stunNotices = undefined
    updateStockHud(player)
    view = new TrainerInterface(player)
    view.update(true)
  },
  left({ player }) {
    show(player, null)
    hideHud(player, [])
    view = undefined
    resetCharacterSession()
    closeNativeStorage()
  },
})

onFrame(() => {
  if (view && view.player === activeTrainee()) {
    updateStockHud(view.player)
    view.update()
  }
})

/** currentInterface gives the local probe the same interface players use. */
export const currentInterface = () => view
