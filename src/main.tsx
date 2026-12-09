import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { carryIn } from './lib/carry'

// the sign-in carried over from the old address must be in place before Firebase starts (App imports it)
carryIn().then(async () => {
  const { default: App } = await import('./App')
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
