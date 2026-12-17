'use strict';
(() => {
  const view = document.getElementById('view');
  const bar = document.getElementById('bar');
  const address = document.getElementById('address');
  const copy = document.getElementById('copy');
  const home = document.getElementById('home');
  let showBar = true;

  copy.addEventListener('click', async () => {
    if (!address.value) return;
    try {
      await navigator.clipboard.writeText(address.value);
    } catch (e) {
      address.select();
      try { document.execCommand('copy'); } catch (e2) { /* ignore */ }
    }
  });
  home.addEventListener('click', () => { try { window.relayShell.goHome(); } catch (e) { /* ignore */ } });

  window.relayShell.onInit((init) => {
    showBar = !!init.showBar;
    bar.classList.toggle('hidden', !showBar);
    if (showBar) {
      address.value = '';
      copy.disabled = true;
    }
    view.setAttribute('src', init.url);
  });
  window.relayShell.onAddress((addr) => {
    if (!showBar) return;
    address.value = addr || '';
    copy.disabled = !addr;
  });
})();
