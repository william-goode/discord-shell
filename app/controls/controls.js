'use strict';

// Runs in the shell's own layout map, never in Discord's page.
// A button reads as pressed, and its cell is filled, while its list is shown.

for (const button of document.querySelectorAll('button')) {
  button.addEventListener('click', () => window.shell.toggle(button.id));
}

window.shell.onState((state) => {
  document.getElementById('servers').setAttribute('aria-pressed', String(!state.serversCollapsed));
  document.getElementById('channels').setAttribute('aria-pressed', String(!state.channelsCollapsed));
});
