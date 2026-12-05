import { App } from '@modelcontextprotocol/ext-apps'
import { version } from '../../plugins/efitware/.codex-plugin/plugin.json'
import { startEmbed } from './embed'
import './styles.css'

const app = new App({ name: 'eFitware', version }, { availableDisplayModes: ['inline', 'fullscreen'] })
void startEmbed({ app, root: document.getElementById('embed')!, locale: navigator.language })
