import { hideHud, jsx, log, route, show } from 'modlock'
import { resetCharacterSession } from '../character'
import { useDrainRoute } from '../drain-warning'
import { activeTrainee, startGameplay } from '../gameplay'
import { registerScore } from '../score'
import { registerTrainerCommands } from '../trainer-commands'
import { closeNativeStorage, nativeScoreStorage, nativeStorageLoading,
  openNativeStorage, retryNativeSave } from './storage'
import { nativeBackupAction, resetNativeBackup } from './backup'

useDrainRoute((player, visible) => route(player, 'draining', visible))
registerTrainerCommands({ busy: nativeStorageLoading, retry: retryNativeSave, nativeBackup: true })

// A server join can succeed before Steam loads the trainer interface.
// Its first valid score request confirms the HUD script is running.
let awaitingHud = false
registerScore((player, sequence, score, library) => {
  const fields = nativeScoreStorage(score, library)
  fields.ScoreSequence = Number(sequence)
  if (awaitingHud) {
    awaitingHud = false
    log('Trainer HUD connected. Press Tab for settings.')
  }
  route(player, 'score', fields)
})

startGameplay('stock', {
  joined(connection) {
    resetCharacterSession()
    resetNativeBackup()
    openNativeStorage(connection.player)
    awaitingHud = true
    log('Waiting for the trainer HUD…')
    hideHud(connection.player, ['topBar', 'minimap', 'brokerCountdown', 'levelUp'])
    show(connection.player, jsx('layout', {
      src: 'trainer.xml',
      style: { width: '100%', height: '100%' },
      onAction(player, action, payload) {
        if (action === 'backup' && activeTrainee()?.slot === player.slot) nativeBackupAction(player, payload)
      },
    }))
  },
  left() {
    resetCharacterSession()
    resetNativeBackup()
    closeNativeStorage()
  },
})
