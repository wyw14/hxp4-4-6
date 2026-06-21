import { CRTRenderer } from './renderer';
import { AudioManager } from './audio';
import { KnobController, type KnobParam } from './knobs';
import {
  findBestSignalMatch,
  getSignalColor,
  WeatherSystem,
  lerp,
  clamp,
  type SignalMatch
} from './signal';
import type { Signal, SignalsData, TunerState, WeatherOffset } from './types';

class Game {
  private renderer: CRTRenderer | null = null;
  private audioManager: AudioManager;
  private knobController: KnobController | null = null;
  private weatherSystem: WeatherSystem | null = null;

  private signals: Signal[] = [];
  private tempSignals: Map<string, Signal> = new Map();
  private tempCounter: number = 0;
  private tuner: TunerState = { vhf: 100, uhf: 400, antenna: 180 };
  private weatherOffset: WeatherOffset = { vhfShift: 0, uhfShift: 0, antennaShift: 0 };
  private currentMatch: SignalMatch = { signal: null, strength: 0, vhfMatch: 0, uhfMatch: 0, antennaMatch: 0 };

  private smoothedStrength: number = 0;
  private smoothedDistortion: number = 1;
  private smoothedStatic: number = 1;
  private smoothedVhsTint: number = 0;
  private smoothedSignalColor: [number, number, number] = [0.08, 0.08, 0.1];

  private foundSignals: Set<string> = new Set();
  private signalOverlayActive: boolean = false;
  private binaryStream: string = '';
  private binaryTimer: number = 0;

  private elements: {
    signalFill: HTMLElement;
    signalOverlay: HTMLElement;
    signalName: HTMLElement;
    signalDescription: HTMLElement;
    binaryStream: HTMLElement;
    foundCount: HTMLElement;
    audioToggle: HTMLButtonElement;
    broadcastStudio: HTMLElement;
    studioToggle: HTMLButtonElement;
    bcName: HTMLInputElement;
    bcDesc: HTMLInputElement;
    bcVhfMin: HTMLInputElement;
    bcVhfMax: HTMLInputElement;
    bcUhfMin: HTMLInputElement;
    bcUhfMax: HTMLInputElement;
    bcAntMin: HTMLInputElement;
    bcAntMax: HTMLInputElement;
    bcIntensity: HTMLInputElement;
    bcIntensityVal: HTMLElement;
    bcCreate: HTMLButtonElement;
    bcClear: HTMLButtonElement;
    tempListEmpty: HTMLElement;
    tempListItems: HTMLElement;
  };

  constructor() {
    this.audioManager = new AudioManager();
    this.elements = this.getElements();
  }

  private getElements() {
    const get = (id: string): HTMLElement => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Element not found: ${id}`);
      return el;
    };

    return {
      signalFill: get('signalFill'),
      signalOverlay: get('signalOverlay'),
      signalName: get('signalOverlay').querySelector('.signal-name') as HTMLElement,
      signalDescription: get('signalOverlay').querySelector('.signal-description') as HTMLElement,
      binaryStream: get('signalOverlay').querySelector('.binary-stream') as HTMLElement,
      foundCount: get('foundCount'),
      audioToggle: get('audioToggle') as HTMLButtonElement,
      broadcastStudio: get('broadcastStudio'),
      studioToggle: get('studioToggle') as HTMLButtonElement,
      bcName: get('bcName') as HTMLInputElement,
      bcDesc: get('bcDesc') as HTMLInputElement,
      bcVhfMin: get('bcVhfMin') as HTMLInputElement,
      bcVhfMax: get('bcVhfMax') as HTMLInputElement,
      bcUhfMin: get('bcUhfMin') as HTMLInputElement,
      bcUhfMax: get('bcUhfMax') as HTMLInputElement,
      bcAntMin: get('bcAntMin') as HTMLInputElement,
      bcAntMax: get('bcAntMax') as HTMLInputElement,
      bcIntensity: get('bcIntensity') as HTMLInputElement,
      bcIntensityVal: get('bcIntensityVal') as HTMLElement,
      bcCreate: get('bcCreate') as HTMLButtonElement,
      bcClear: get('bcClear') as HTMLButtonElement,
      tempListEmpty: get('tempListEmpty'),
      tempListItems: get('tempListItems')
    };
  }

  async init(): Promise<void> {
    try {
      const signalsData = await this.loadSignals();
      this.signals = signalsData.signals;
      this.weatherSystem = new WeatherSystem(signalsData.weatherConfig);
    } catch (e) {
      console.error('Failed to load signals:', e);
      return;
    }

    const canvas = document.getElementById('glCanvas') as HTMLCanvasElement;
    this.renderer = new CRTRenderer(canvas);

    this.knobController = new KnobController([
      {
        param: 'vhf',
        element: document.getElementById('vhfKnob')!,
        valueElement: document.getElementById('vhfValue')!,
        min: 0,
        max: 250,
        initialValue: 100,
        sensitivity: 0.8
      },
      {
        param: 'uhf',
        element: document.getElementById('uhfKnob')!,
        valueElement: document.getElementById('uhfValue')!,
        min: 100,
        max: 800,
        initialValue: 400,
        sensitivity: 1.2
      },
      {
        param: 'antenna',
        element: document.getElementById('antennaKnob')!,
        valueElement: document.getElementById('antennaValue')!,
        min: 0,
        max: 360,
        initialValue: 180,
        sensitivity: 1.5
      }
    ], (param: KnobParam, value: number) => {
      this.tuner[param] = value;
    });

    this.elements.audioToggle.addEventListener('click', async () => {
      if (!this.audioManager['isInitialized']) {
        await this.audioManager.init();
      }
      this.audioManager.resume();
      const enabled = this.audioManager.toggle();
      this.elements.audioToggle.classList.toggle('active', enabled);
    });

    this.elements.studioToggle.addEventListener('click', () => {
      this.elements.broadcastStudio.classList.toggle('collapsed');
      this.elements.studioToggle.textContent = this.elements.broadcastStudio.classList.contains('collapsed') ? '+' : '−';
    });

    this.elements.bcIntensity.addEventListener('input', () => {
      const val = parseFloat(this.elements.bcIntensity.value);
      this.elements.bcIntensityVal.textContent = val.toFixed(2);
    });

    this.elements.bcCreate.addEventListener('click', () => {
      this.createTempSignal();
    });

    this.elements.bcClear.addEventListener('click', () => {
      this.clearAllTempSignals();
    });

    this.refreshTempListUI();

    window.addEventListener('resize', () => {
      this.renderer?.resize();
    });

    void this.knobController;

    this.animate();
  }

  private createTempSignal(): void {
    const name = this.elements.bcName.value.trim() || 'Unnamed Broadcast';
    const desc = this.elements.bcDesc.value.trim() || 'Temporary transmission';
    let vhfMin = parseFloat(this.elements.bcVhfMin.value);
    let vhfMax = parseFloat(this.elements.bcVhfMax.value);
    let uhfMin = parseFloat(this.elements.bcUhfMin.value);
    let uhfMax = parseFloat(this.elements.bcUhfMax.value);
    let antMin = parseFloat(this.elements.bcAntMin.value);
    let antMax = parseFloat(this.elements.bcAntMax.value);
    const intensity = parseFloat(this.elements.bcIntensity.value);

    if (vhfMin > vhfMax) [vhfMin, vhfMax] = [vhfMax, vhfMin];
    if (uhfMin > uhfMax) [uhfMin, uhfMax] = [uhfMax, uhfMin];
    if (antMin > antMax) [antMin, antMax] = [antMax, antMin];

    vhfMin = clamp(vhfMin, 0, 250);
    vhfMax = clamp(vhfMax, 0, 250);
    uhfMin = clamp(uhfMin, 100, 800);
    uhfMax = clamp(uhfMax, 100, 800);
    antMin = clamp(antMin, 0, 360);
    antMax = clamp(antMax, 0, 360);

    if (vhfMin === vhfMax) vhfMax = vhfMin + 1;
    if (uhfMin === uhfMax) uhfMax = uhfMin + 1;
    if (antMin === antMax) antMax = antMin + 1;

    this.tempCounter++;
    const id = `temp_${Date.now()}_${this.tempCounter}`;
    const fragment = '#' + Array.from({ length: 24 }, () => Math.round(Math.random()).toString()).join('');

    const tempSignal: Signal = {
      id,
      name,
      description: desc,
      fragmentPath: fragment,
      vhfRange: [vhfMin, vhfMax],
      uhfRange: [uhfMin, uhfMax],
      antennaAngle: [antMin, antMax],
      intensity: Math.max(0.1, Math.min(1, intensity)),
      weatherAffected: false
    };

    this.tempSignals.set(id, tempSignal);
    this.signals.push(tempSignal);
    this.refreshTempListUI();
    this.updateFoundCount();
  }

  private removeTempSignal(id: string): void {
    if (this.tempSignals.has(id)) {
      this.tempSignals.delete(id);
      this.signals = this.signals.filter(s => s.id !== id);
      this.refreshTempListUI();
      this.updateFoundCount();
    }
  }

  private clearAllTempSignals(): void {
    for (const id of this.tempSignals.keys()) {
      this.signals = this.signals.filter(s => s.id !== id);
    }
    this.tempSignals.clear();
    this.refreshTempListUI();
    this.updateFoundCount();
  }

  private refreshTempListUI(): void {
    const items = this.elements.tempListItems;
    items.innerHTML = '';

    if (this.tempSignals.size === 0) {
      this.elements.tempListEmpty.style.display = 'block';
      return;
    }

    this.elements.tempListEmpty.style.display = 'none';

    for (const signal of this.tempSignals.values()) {
      const item = document.createElement('div');
      item.className = 'temp-signal-item';

      const info = document.createElement('div');
      info.className = 'temp-signal-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'temp-signal-name';
      nameEl.textContent = signal.name;

      const metaEl = document.createElement('div');
      metaEl.className = 'temp-signal-meta';
      metaEl.textContent = `VHF ${signal.vhfRange[0]}-${signal.vhfRange[1]} | UHF ${signal.uhfRange[0]}-${signal.uhfRange[1]} | ANT ${signal.antennaAngle[0]}-${signal.antennaAngle[1]} | I ${signal.intensity.toFixed(2)}`;

      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const removeBtn = document.createElement('button');
      removeBtn.className = 'temp-signal-remove';
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', () => {
        this.removeTempSignal(signal.id);
      });

      item.appendChild(info);
      item.appendChild(removeBtn);
      items.appendChild(item);
    }
  }

  private updateFoundCount(): void {
    this.elements.foundCount.textContent = `Signals found: ${this.foundSignals.size} / ${this.signals.length}`;
  }

  private async loadSignals(): Promise<SignalsData> {
    const response = await fetch('/signals.json');
    if (!response.ok) throw new Error('Failed to load signals');
    return response.json();
  }

  private updateSignalMatch(): void {
    this.currentMatch = findBestSignalMatch(this.tuner, this.signals, this.weatherOffset);
  }

  private updateSmoothing(): void {
    const targetStrength = this.currentMatch.strength;
    this.smoothedStrength = lerp(this.smoothedStrength, targetStrength, 0.12);

    const targetDistortion = 1 - this.smoothedStrength * 0.85;
    this.smoothedDistortion = lerp(this.smoothedDistortion, targetDistortion, 0.1);

    const targetStatic = 1 - this.smoothedStrength * 0.7;
    this.smoothedStatic = lerp(this.smoothedStatic, targetStatic, 0.15);

    const targetVhsTint = this.smoothedStrength > 0.4 ? this.smoothedStrength : 0;
    this.smoothedVhsTint = lerp(this.smoothedVhsTint, targetVhsTint, 0.08);

    const targetColor = getSignalColor(this.currentMatch.signal, this.smoothedStrength);
    this.smoothedSignalColor = [
      lerp(this.smoothedSignalColor[0], targetColor[0], 0.1),
      lerp(this.smoothedSignalColor[1], targetColor[1], 0.1),
      lerp(this.smoothedSignalColor[2], targetColor[2], 0.1)
    ];
  }

  private updateUI(): void {
    const fillPercent = Math.min(100, this.smoothedStrength * 100);
    this.elements.signalFill.style.width = `${fillPercent.toFixed(1)}%`;

    const shouldShowOverlay = this.smoothedStrength > 0.7;
    if (shouldShowOverlay !== this.signalOverlayActive) {
      this.signalOverlayActive = shouldShowOverlay;
      this.elements.signalOverlay.classList.toggle('active', shouldShowOverlay);

      if (shouldShowOverlay && this.currentMatch.signal) {
        const signal = this.currentMatch.signal;
        this.elements.signalName.textContent = signal.name;
        this.elements.signalDescription.textContent = signal.description;
        this.binaryStream = signal.fragmentPath;

        if (!this.foundSignals.has(signal.id)) {
          this.foundSignals.add(signal.id);
          this.elements.foundCount.textContent = `Signals found: ${this.foundSignals.size} / ${this.signals.length}`;
        }
      }
    }

    this.binaryTimer += 1;
    if (this.binaryTimer > 3 && this.signalOverlayActive) {
      this.binaryTimer = 0;
      const len = this.binaryStream.length;
      const extra = Math.floor(Math.random() * 12) + 4;
      let display = this.binaryStream;
      for (let i = 0; i < extra; i++) {
        display += Math.random() > 0.5 ? '1' : '0';
      }
      this.elements.binaryStream.textContent = display.substring(0, Math.min(len + extra, 80));
    }
  }

  private animate(): void {
    if (this.weatherSystem) {
      const weatherResult = this.weatherSystem.update();
      this.weatherOffset = weatherResult.offset;
      this.updateSignalMatch();
      this.updateSmoothing();

      if (this.renderer) {
        this.renderer.render({
          signalStrength: this.smoothedStrength,
          staticAmount: this.smoothedStatic,
          distortionAmount: this.smoothedDistortion,
          vhsTint: this.smoothedVhsTint,
          signalColor: this.smoothedSignalColor,
          rainIntensity: weatherResult.rainIntensity,
          flash: weatherResult.flash
        });
      }

      this.audioManager.setNoiseIntensity(this.smoothedStrength);
      if (this.currentMatch.signal && this.smoothedStrength > 0.3) {
        let baseFreq: number;
        const sigId = this.currentMatch.signal.id;
        if (sigId === 'signal_01') baseFreq = 220;
        else if (sigId === 'signal_02') baseFreq = 440;
        else if (sigId === 'signal_03') baseFreq = 660;
        else if (sigId.startsWith('temp_')) {
          const hash = sigId.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
          baseFreq = 180 + (hash % 40) * 15;
        }
        else baseFreq = 330;
        const wobble = Math.sin(performance.now() * 0.008) * 15;
        this.audioManager.setSignalTone(baseFreq + wobble, this.smoothedStrength);
      } else {
        this.audioManager.setSignalTone(0, 0);
      }
      this.audioManager.update();

      this.updateUI();
    }

    requestAnimationFrame(() => this.animate());
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  const game = new Game();
  await game.init();
});
