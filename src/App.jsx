import React, { useEffect, useMemo, useState } from 'react';
import './App.css';

/* ====== Mini RISC-V State (C 구조체를 JS로 옮긴 뼈대) ====== */

class MiniRV32IMAState {
  constructor() {
    this.regs = new Uint32Array(32);

    this.pc = 0;
    this.mstatus = 0;
    this.cyclel = 0;
    this.cycleh = 0;

    this.timerl = 0;
    this.timerh = 0;
    this.timermatchl = 0;
    this.timermatchh = 0;

    this.mscratch = 0;
    this.mtvec = 0;
    this.mie = 0;
    this.mip = 0;

    this.mepc = 0;
    this.mtval = 0;
    this.mcause = 0;

    // extraflags: bit0..1 = privilege, bit2 = WFI 등
    this.extraflags = 0;
  }

  reset() {
    for (let i = 0; i < 32; i++) this.regs[i] = 0;
    this.pc = 0x80000000 >>> 0; // MINIRV32_RAM_IMAGE_OFFSET
    this.mstatus = 0;
    this.cyclel = 0;
    this.cycleh = 0;
    this.timerl = 0;
    this.timerh = 0;
    this.timermatchl = 0;
    this.timermatchh = 0;
    this.mscratch = 0;
    this.mtvec = 0;
    this.mie = 0;
    this.mip = 0;
    this.mepc = 0;
    this.mtval = 0;
    this.mcause = 0;
    this.extraflags = 0;
  }
}

/* ====== RAM 래퍼 ====== */

class RiscVRAM {
  constructor(sizeBytes) {
    this.size = sizeBytes;
    this.buffer = new ArrayBuffer(sizeBytes);
    this.u8 = new Uint8Array(this.buffer);
    this.u16 = new Uint16Array(this.buffer);
    this.u32 = new Uint32Array(this.buffer);
  }

  load1(ofs) {
    return this.u8[ofs] | 0;
  }

  load2(ofs) {
    return this.u16[ofs >>> 1] | 0;
  }

  load4(ofs) {
    return this.u32[ofs >>> 2] >>> 0;
  }

  load1Signed(ofs) {
    let v = this.u8[ofs] | 0;
    return v & 0x80 ? v | ~0xff : v;
  }

  load2Signed(ofs) {
    let v = this.u16[ofs >>> 1] | 0;
    return v & 0x8000 ? v | ~0xffff : v;
  }

  store1(ofs, val) {
    this.u8[ofs] = val & 0xff;
  }

  store2(ofs, val) {
    this.u16[ofs >>> 1] = val & 0xffff;
  }

  store4(ofs, val) {
    this.u32[ofs >>> 2] = val >>> 0;
  }
}

/* ====== MiniRV32IMACore: 실제 에뮬레이터 한 개 (자식 코어) ====== */

class MiniRV32IMACore {
  /**
   * @param {string} id
   * @param {(msg: any) => void} portSendFn // 리액트로 메시지 보내는 콜백
   */
  constructor(id, portSendFn) {
    this.id = id;
    this.state = new MiniRV32IMAState();
    this.ram = new RiscVRAM(4 * 1024 * 1024); // 4MB
    this.running = false;
    this.intervalHandle = null;
    this.portSend = portSendFn;
    this.lastError = null;
    this.instructionCountPerTick = 200;
  }

  reset() {
    this.stop();
    this.state.reset();
    this.lastError = null;
    this.loadDummyProgram();
  }

  loadDummyProgram() {
    // RAM 전체를 NOP (0x00000013) 으로 채움
    const u32 = this.ram.u32;
    for (let i = 0; i < u32.length; i++) {
      u32[i] = 0x00000013 >>> 0;
    }
    this.state.pc = 0x80000000 >>> 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.intervalHandle = setInterval(() => {
      try {
        this.stepMany(this.instructionCountPerTick);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(e);
        this.lastError = msg;
        this.running = false;
        if (this.intervalHandle) clearInterval(this.intervalHandle);
        this.intervalHandle = null;
        this.portSend({
          type: 'core-error',
          coreId: this.id,
          error: msg,
        });
      }
    }, 30);
  }

  stop() {
    this.running = false;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  stepMany(count) {
    const state = this.state;
    const ram = this.ram;
    const RAM_OFFSET = 0x80000000 >>> 0;
    const RAM_SIZE = ram.size >>> 0;

    for (let i = 0; i < count; i++) {
      let pc = state.pc >>> 0;
      let ofs_pc = (pc - RAM_OFFSET) >>> 0;

      if (ofs_pc >= RAM_SIZE) {
        this.lastError = 'PC out of RAM range';
        throw new Error(this.lastError);
      }
      if (ofs_pc & 3) {
        this.lastError = 'Misaligned PC';
        throw new Error(this.lastError);
      }

      const ir = ram.load4(ofs_pc) >>> 0;

      // cycle 증가
      state.cyclel = (state.cyclel + 1) >>> 0;
      if (state.cyclel === 0) state.cycleh = (state.cycleh + 1) >>> 0;

      // 0x00000013 = ADDI x0,x0,0 (NOP)
      // 0x00000000 = 빈 메모리 → 여기서도 NOP 취급
      if (ir === 0x00000013 || ir === 0x00000000) {
        // NOP
      } else {
        this.lastError = `Unimplemented opcode: 0x${ir.toString(16)}`;
        throw new Error(this.lastError);
      }

      state.pc = (state.pc + 4) >>> 0;
    }
  }

  // 부모(리액트) → 코어
  handlePortMessage(msg) {
    if (!msg) return;
    if (msg.type === 'terminal-input') {
      const cmd = String(msg.payload || '').trim();
      this.handleTerminalCommand(cmd);
    }
  }

  handleTerminalCommand(cmd) {
    if (!cmd) return;

    switch (true) {
      case cmd === 'step':
        this.stepMany(1);
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: `[${this.id}] step 1 → pc=0x${this.state.pc
            .toString(16)
            .padStart(8, '0')}, cycle=${this.state.cyclel}`,
        });
        break;
      case cmd.startsWith('step '): {
        const n = parseInt(cmd.split(' ')[1], 10);
        if (!Number.isFinite(n) || n <= 0) {
          this.portSend({
            type: 'terminal-output',
            coreId: this.id,
            payload: `[${this.id}] step: 잘못된 숫자`,
            level: 'error',
          });
          break;
        }
        this.stepMany(n);
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: `[${this.id}] step ${n} → pc=0x${this.state.pc
            .toString(16)
            .padStart(8, '0')}, cycle=${this.state.cyclel}`,
        });
        break;
      }
      case cmd === 'regs':
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: this.dumpRegs(),
        });
        break;
      case cmd === 'uname':
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: 'mini-rv32ima-js linux-like 0.0.1 (mock)',
        });
        break;
      case cmd.startsWith('echo '):
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: cmd.slice(5),
        });
        break;
      default:
        this.portSend({
          type: 'terminal-output',
          coreId: this.id,
          payload: `[${this.id}] 알 수 없는 명령: ${cmd}`,
          level: 'error',
        });
    }
  }

  dumpRegs() {
    const { regs, pc, cyclel, cycleh } = this.state;
    let lines = [];
    lines.push(
      `[${this.id}] pc=0x${pc
        .toString(16)
        .padStart(8, '0')} cycle=${cyclel} (hi=${cycleh})`
    );
    for (let i = 0; i < 32; i++) {
      lines.push(
        `x${String(i).padStart(2, '0')} = 0x${regs[i]
          .toString(16)
          .padStart(8, '0')}`
      );
    }
    return lines.join('\n');
  }
}

/* ====== Core 카드 컴포넌트 ====== */

function CoreCard({ core, onLog }) {
  const { state, running, lastError, id } = core;

  const status = lastError ? 'error' : running ? 'running' : 'stopped';

  const onAction = (action) => {
    switch (action) {
      case 'start':
        core.start();
        onLog('system', `[${id}] started`);
        break;
      case 'stop':
        core.stop();
        onLog('system', `[${id}] stopped`);
        break;
      case 'reset':
        core.reset();
        onLog('system', `[${id}] reset`);
        break;
      case 'step':
        try {
          core.stepMany(1);
          onLog(
            'system',
            `[${id}] step → pc=0x${core.state.pc.toString(16).padStart(8, '0')}`
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          onLog('error', `[${id}] step error: ${msg}`);
        }
        break;
      default:
        break;
    }
  };

  return (
    <article className="core-card">
      <div className="core-header">
        <div>
          <div className="core-title">CPU Core</div>
          <div className="core-id">{id}</div>
        </div>
        <div className="core-status-pill" data-state={status}>
          <span className="core-status-dot" />
          <span className="core-status-text">{status}</span>
        </div>
      </div>
      <div className="core-body">
        <div className="core-stats">
          <div>
            <div className="core-stat-label">PC</div>
            <div className="core-stat-value" data-field="pc">
              {`0x${state.pc.toString(16).padStart(8, '0')}`}
            </div>
          </div>
          <div>
            <div className="core-stat-label">Cycle</div>
            <div className="core-stat-value" data-field="cycle">
              {state.cyclel}
            </div>
          </div>
          <div>
            <div className="core-stat-label">Error</div>
            <div className="core-stat-value" data-field="error">
              {lastError || '—'}
            </div>
          </div>
          <div>
            <div className="core-stat-label">Running</div>
            <div className="core-stat-value" data-field="running">
              {String(running)}
            </div>
          </div>
        </div>

        <div className="core-controls">
          <button
            type="button"
            data-action="start"
            className="primary"
            onClick={() => onAction('start')}
          >
            ▶ Start
          </button>
          <button
            type="button"
            data-action="stop"
            onClick={() => onAction('stop')}
          >
            ⏸ Stop
          </button>
          <button
            type="button"
            data-action="reset"
            onClick={() => onAction('reset')}
          >
            ↺ Reset
          </button>
          <button
            type="button"
            data-action="step"
            onClick={() => onAction('step')}
          >
            Step
          </button>
        </div>
      </div>
    </article>
  );
}

/* ====== 메인 App ====== */

function App() {
  // 코어 4개 생성 (한 번만)
  const cores = useMemo(() => {
    const logsBuffer = []; // 초기 버퍼 (useMemo 안에서는 setState 못 쓰니까 버퍼만)
    const portSend = (msg) => {
      // portSend는 나중에 setLogs에서 래핑해서 다시 바꿀 거라
      // 여기선 일단 버퍼에 쌓아두는 용도
      logsBuffer.push(msg);
    };

    const arr = [];
    for (let i = 0; i < 4; i++) {
      const id = `core-${i}`;
      const core = new MiniRV32IMACore(id, portSend);
      core.reset();
      arr.push(core);
    }
    return arr;
  }, []);

  // 로그
  const [logs, setLogs] = useState([]);
  const [selectedCoreId, setSelectedCoreId] = useState('core-0');
  // 강제 리렌더용
  const [, setTick] = useState(0);

  // portSend를 실제 setLogs와 연결
  useEffect(() => {
    cores.forEach((core) => {
      core.portSend = (msg) => {
        if (!msg) return;
        if (msg.type === 'terminal-output') {
          setLogs((prev) => [
            ...prev,
            {
              id: `${Date.now()}-${Math.random()}`,
              coreId: msg.coreId,
              level: msg.level === 'error' ? 'error' : 'core',
              text: msg.payload,
            },
          ]);
        } else if (msg.type === 'core-error') {
          setLogs((prev) => [
            ...prev,
            {
              id: `${Date.now()}-${Math.random()}`,
              coreId: msg.coreId,
              level: 'error',
              text: `core error: ${msg.error}`,
            },
          ]);
        }
      };
    });
  }, [cores]);

  // 200ms마다 코어 상태 강제 리렌더
  useEffect(() => {
    const handle = setInterval(() => {
      setTick((t) => t + 1);
    }, 200);
    return () => clearInterval(handle);
  }, []);

  const logToTerminal = (level, text, coreId) => {
    setLogs((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random()}`,
        coreId: coreId || null,
        level,
        text,
      },
    ]);
  };

  const handleTerminalSubmit = (e) => {
    e.preventDefault();
    const form = e.target;
    const inputEl = form.elements['terminal-input'];
    const value = inputEl.value.trim();
    if (!value) return;

    logToTerminal('input', `$ ${value}`, selectedCoreId);

    const core = cores.find((c) => c.id === selectedCoreId);
    if (core) {
      core.handlePortMessage({
        type: 'terminal-input',
        payload: value,
      });
    }
    inputEl.value = '';
  };

  return (
    <main className="app">
      <header className="app-header">
        <h1>가상 RISC-V CPU 클러스터 (React)</h1>
        <p>부모(App) 안에 자식 CPU 코어 4개 · 포트 & 메시지 기반 통신</p>
      </header>

      <section className="cluster">
        {cores.map((core) => (
          <CoreCard
            key={core.id}
            core={core}
            onLog={(level, text) => logToTerminal(level, text, core.id)}
          />
        ))}
      </section>

      <section className="terminal-panel">
        <header>
          <h2>가상 터미널</h2>
          <label>
            대상 코어:
            <select
              value={selectedCoreId}
              onChange={(e) => setSelectedCoreId(e.target.value)}
            >
              {cores.map((core) => (
                <option key={core.id} value={core.id}>
                  {core.id}
                </option>
              ))}
            </select>
          </label>
        </header>
        <div className="terminal">
          <pre id="terminal-output">
            {logs.map((log) => (
              <div key={log.id} className={`log-line ${log.level}`}>{`[${
                log.coreId || 'sys'
              }] ${log.text}`}</div>
            ))}
          </pre>
        </div>
        <form id="terminal-form" onSubmit={handleTerminalSubmit}>
          <input
            name="terminal-input"
            id="terminal-input"
            type="text"
            placeholder="예: step 10, regs, echo hello, uname ..."
            autoComplete="off"
          />
          <button type="submit">전송</button>
        </form>
      </section>

      <footer className="app-footer">
        <p>
          CPU 에뮬레이터는 mini-rv32ima의 구조를 JS로 옮긴 <strong>뼈대</strong>
          입니다. 실제 리눅스를 부팅하려면 명령어 셋 전체 포팅과 커널/루트fs
          로딩이 추가로 필요해요.
        </p>
      </footer>
    </main>
  );
}

export default App;
