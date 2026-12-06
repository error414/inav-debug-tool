import { useEffect, useState, type ReactNode } from 'react'
import { AdsbSimulator } from './adsb/AdsbSimulator'
import { Icon, IconButton } from './components/ui'
import { I2cSimulator } from './i2c/I2cSimulator'
import { DebugLogScreen } from './DebugLogScreen'
import { MspPassthrough } from './MspPassthrough'
import { usePersistentState } from './store/hooks'
import { debugStore, logStore } from './store/logStore'
import { applyTheme, type ThemeMode } from './styles/theme'

type Screen = 'home' | 'msp' | 'debug' | 'simulators' | 'adsb' | 'i2c'

interface Choice {
  icon: string
  title: string
  text: string
  /** Colour of the card. */
  tone: 'primary' | 'tertiary' | 'success' | 'warning'
  onClick: () => void
}

/** Start screens: nothing but a row of large square cards to pick from. */
function Chooser({ title, choices }: { title: string; choices: Choice[] }): ReactNode {
  return (
    <main className="chooser">
      <h1 className="chooser-title">{title}</h1>
      <div className="chooser-cards">
        {choices.map((c) => (
          <button key={c.title} type="button" className={`choice-card c-${c.tone}`} onClick={c.onClick}>
            <Icon name={c.icon} />
            <span className="title-large">{c.title}</span>
            <span className="body-medium">{c.text}</span>
          </button>
        ))}
      </div>
    </main>
  )
}

export function App(): ReactNode {
  const [theme, setTheme] = usePersistentState<ThemeMode>('mspdebug.theme', 'dark')
  // The app always opens on the start screen.
  const [screen, setScreen] = useState<Screen>('home')

  useEffect(() => applyTheme(theme), [theme])

  // Capture MSP traffic no matter which screen is showing.
  useEffect(() => window.mspDebug.onEntries((entries) => logStore.append(entries)), [])
  useEffect(() => window.mspDebug.onDebugEntries((entries) => debugStore.append(entries)), [])

  const toggleTheme = (): void => setTheme(theme === 'dark' ? 'light' : 'dark')
  const themeButton = <IconButton icon={theme === 'dark' ? 'light_mode' : 'dark_mode'} label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={toggleTheme} />

  if (screen === 'msp') return <MspPassthrough theme={theme} onToggleTheme={toggleTheme} onHome={() => setScreen('home')} />
  if (screen === 'debug') return <DebugLogScreen themeButton={themeButton} onBack={() => setScreen('home')} />
  if (screen === 'adsb') return <AdsbSimulator theme={theme} themeButton={themeButton} onBack={() => setScreen('simulators')} />
  if (screen === 'i2c') return <I2cSimulator themeButton={themeButton} onBack={() => setScreen('simulators')} />

  return (
    <div className="app shell">
      <header className="topbar">
        {screen === 'simulators' ? <IconButton icon="arrow_back" label="Back to the start screen" onClick={() => setScreen('home')} /> : <span style={{ width: 40 }} />}
        <span className="spacer" />
        {themeButton}
      </header>
      {screen === 'home' ? (
        <Chooser
          title="INAV Debug Tool"
          choices={[
            { icon: 'swap_horiz', tone: 'primary', title: 'MSP pass-through', text: 'Sit between the configurator and the flight controller and watch every MSP message.', onClick: () => setScreen('msp') },
            { icon: 'terminal', tone: 'warning', title: 'Debug log', text: 'Connect to the flight controller and read the firmware log it sends as MSP_DEBUGMSG.', onClick: () => setScreen('debug') },
            { icon: 'developer_board', tone: 'tertiary', title: 'Device simulator', text: 'Pretend to be a peripheral connected to a flight controller UART or I2C bus.', onClick: () => setScreen('simulators') }
          ]}
        />
      ) : (
        <Chooser
          title="Device simulator"
          choices={[
            { icon: 'flight', tone: 'success', title: 'ADS-B receiver', text: 'Simulated air traffic sent to the flight controller as MAVLink ADSB_VEHICLE messages.', onClick: () => setScreen('adsb') },
            { icon: 'lan', tone: 'primary', title: 'I2C devices', text: 'An ESP32 on the I2C bus of the flight controller answers as virtual devices, starting with an SSD1306 display.', onClick: () => setScreen('i2c') }
          ]}
        />
      )}
    </div>
  )
}
