import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import './landing.css'
import { Landing } from './Landing'
import { carryIn } from '../lib/carry'

void carryIn() // the landing has no sign-in of its own; the app picks the carried session up later

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Landing />
  </StrictMode>,
)
