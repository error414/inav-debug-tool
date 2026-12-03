import type { ReactNode } from 'react'
import { Button, Dialog } from './ui'

interface Props {
  /** What is still connected, e.g. "The flight controller". */
  what: string
  onDisconnect: () => void
  onKeep: () => void
  onCancel: () => void
}

/** Asked when leaving a screen whose connection is still open, so nothing stays connected by accident. */
export function LeaveDialog({ what, onDisconnect, onKeep, onCancel }: Props): ReactNode {
  return (
    <Dialog
      title="Disconnect before leaving?"
      onClose={onCancel}
      actions={
        <>
          <Button variant="text" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="outlined" onClick={onKeep}>
            Keep connected
          </Button>
          <Button variant="danger" icon="link_off" onClick={onDisconnect} autoFocus>
            Disconnect
          </Button>
        </>
      }
    >
      {what} is still connected. Disconnect to free the port, or keep the connection running in the background while you use another part of the app.
    </Dialog>
  )
}
