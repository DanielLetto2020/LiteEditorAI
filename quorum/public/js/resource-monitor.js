import { esc } from './utils.js';

function pctTone(pct) {
  const n = Number(pct || 0);
  if (n >= 88) return 'is-crit';
  if (n >= 70) return 'is-warn';
  return 'is-ok';
}

export function createResourceMonitor(container, { api } = {}) {
  let timer = null;
  let popOpen = false;
  let lastSnap = null;
  let mounted = false;
  let docClickBound = false;

  const onDocClick = (ev) => {
    if (!container) return;
    const btn = container.querySelector('#q-resmon-btn');
    if (popOpen && !container.contains(ev.target)) {
      popOpen = false;
      btn?.setAttribute('aria-expanded', 'false');
      const pop = container.querySelector('#q-resmon-pop');
      if (pop) pop.hidden = true;
    }
  };

  function bindDocClick() {
    if (docClickBound || typeof document === 'undefined') return;
    document.addEventListener('click', onDocClick);
    docClickBound = true;
  }

  function unbindDocClick() {
    if (!docClickBound || typeof document === 'undefined') return;
    document.removeEventListener('click', onDocClick);
    docClickBound = false;
  }

  function render() {
    if (!container) return;
    if (!mounted) {
      mounted = true;
      container.innerHTML = `
        <div class="q-resmon-wrap">
          <button type="button" class="q-resmon-pill" id="q-resmon-btn" aria-expanded="false" aria-haspopup="dialog" title="Ресурсы ПК и очередь потоков">
            <span class="q-resmon-dot"></span>
            <span id="q-resmon-summary">CPU — · RAM —</span>
          </button>
          <div class="q-resmon-pop" id="q-resmon-pop" role="dialog" aria-label="Мониторинг ресурсов" hidden></div>
        </div>
      `;
      const btn = container.querySelector('#q-resmon-btn');
      btn?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const pop = container.querySelector('#q-resmon-pop');
        popOpen = pop ? pop.hidden : !popOpen;
        btn.setAttribute('aria-expanded', String(popOpen));
        if (popOpen && typeof document !== 'undefined') {
          const runsPop = document.getElementById('q-runs-pop');
          if (runsPop) runsPop.hidden = true;
          document.getElementById('q-status-pill')?.setAttribute('aria-expanded', 'false');
        }
        renderPopover();
      });
      bindDocClick();
    }

    const sumEl = container.querySelector('#q-resmon-summary');
    const btnEl = container.querySelector('#q-resmon-btn');
    if (!lastSnap) {
      if (sumEl) sumEl.textContent = 'CPU — · RAM —';
      return;
    }

    const cpuPct = Math.round(Number(lastSnap.cpu?.cpuUtilPct || 0));
    const ramUsed = Number(lastSnap.cpu?.usedMemGb || 0);
    const ramTotal = Number(lastSnap.cpu?.totalMemGb || 0);
    const ramPct = ramTotal > 0 ? Math.round((ramUsed / ramTotal) * 100) : 0;
    const gpu = lastSnap.gpu;
    const gpuAvailable = Boolean(gpu?.available);
    const gpuUtil = Math.round(Number(gpu?.utilPct || 0));

    if (sumEl) {
      sumEl.textContent = gpuAvailable
        ? `CPU ${cpuPct}% · GPU ${gpuUtil}%`
        : `CPU ${cpuPct}% · RAM ${ramPct}%`;
    }
    if (btnEl) {
      btnEl.classList.remove('is-ok', 'is-warn', 'is-crit');
      btnEl.classList.add(pctTone(Math.max(cpuPct, gpuAvailable ? gpuUtil : ramPct)));
    }
    if (popOpen) renderPopover();
  }

  function renderPopover() {
    const pop = container?.querySelector('#q-resmon-pop');
    if (!pop) return;
    pop.hidden = !popOpen;
    if (!popOpen) return;
    if (!lastSnap) {
      pop.innerHTML = '<div class="q-muted-sm">Сбор телеметрии ресурсов...</div>';
      return;
    }

    const cpu = lastSnap.cpu || {};
    const gpu = lastSnap.gpu || {};
    const sched = lastSnap.scheduler || {};
    const cpuPct = Math.round(Number(cpu.cpuUtilPct || 0));
    const ramUsed = Number(cpu.usedMemGb || 0).toFixed(1);
    const ramTotal = Number(cpu.totalMemGb || 0).toFixed(1);
    const ramFree = Number(cpu.freeMemGb || 0).toFixed(1);
    const ramPct = Number(cpu.totalMemGb || 0) > 0 ? Math.round((Number(cpu.usedMemGb || 0) / Number(cpu.totalMemGb)) * 100) : 0;

    const vramUsedGb = Number(gpu.vramUsedMb || 0) / 1024;
    const vramTotalGb = Number(gpu.vramTotalMb || 0) / 1024;
    const vramPct = vramTotalGb > 0 ? Math.round((vramUsedGb / vramTotalGb) * 100) : 0;

    pop.innerHTML = `
      <div class="q-resmon-head">
        <strong>⚡ Ресурсы ПК и потоки</strong>
        <span class="q-muted-sm">${esc(cpu.cpuCount || 0)} ядер</span>
      </div>
      <div class="q-resmon-row">
        <div class="q-resmon-row-top"><span>CPU</span><span>${cpuPct}% (load ${Number(cpu.load1 || 0).toFixed(2)})</span></div>
        <div class="q-resmon-bar"><span class="${pctTone(cpuPct)}" style="width:${Math.min(100, cpuPct)}%"></span></div>
      </div>
      <div class="q-resmon-row">
        <div class="q-resmon-row-top"><span>RAM</span><span>${ramUsed} / ${ramTotal} ГБ (своб. ${ramFree})</span></div>
        <div class="q-resmon-bar"><span class="${pctTone(ramPct)}" style="width:${Math.min(100, ramPct)}%"></span></div>
      </div>
      ${
        gpu.available
          ? `
        <div class="q-resmon-row">
          <div class="q-resmon-row-top"><span>GPU ${esc(gpu.name || '')}</span><span>${Math.round(Number(gpu.utilPct || 0))}% · ${gpu.tempC ? `${Math.round(gpu.tempC)}°C` : '—'}</span></div>
          <div class="q-resmon-bar"><span class="${pctTone(gpu.utilPct)}" style="width:${Math.min(100, Number(gpu.utilPct || 0))}%"></span></div>
        </div>
        <div class="q-resmon-row">
          <div class="q-resmon-row-top"><span>VRAM</span><span>${vramUsedGb.toFixed(1)} / ${vramTotalGb.toFixed(1)} ГБ</span></div>
          <div class="q-resmon-bar"><span class="${pctTone(vramPct)}" style="width:${Math.min(100, vramPct)}%"></span></div>
        </div>`
          : '<div class="q-muted-sm">GPU не обнаружен — используется CPU-пул</div>'
      }
      <div class="q-resmon-lanes">
        <span>🧠 LLM: ${Number(sched.thinkBusy || 0)}/${Number(sched.maxThinkSlots || 0)}</span>
        <span>🎮 GPU: ${Number(sched.gpuBusy || 0)}/${Number(sched.maxGpuSlots || 0)} (очер. ${Number(sched.gpuQueued || 0)})</span>
        <span>⚙️ CPU: ${Number(sched.cpuBusy || 0)}/${Number(sched.maxCpuSlots || 0)} (очер. ${Number(sched.cpuQueued || 0)})</span>
      </div>
    `;
  }

  async function refresh() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (typeof api?.getSystemResources !== 'function') return;
    try {
      const snap = await api.getSystemResources();
      if (snap && snap.ok !== false) {
        lastSnap = snap;
        render();
      }
    } catch {
      // non-fatal polling error
    }
  }

  function start() {
    bindDocClick();
    render();
    void refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(() => { void refresh(); }, 4000);
  }

  function stop() {
    unbindDocClick();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, refresh, render };
}
