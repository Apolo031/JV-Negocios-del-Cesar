'use client';

import { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { storage } from '@/lib/firebaseClient';
import { useAuth } from '@/contexts/AuthContext';
import { useData } from '@/contexts/DataContext';
import ChartCanvas from '@/components/charts/ChartCanvas';
import { BRANCHES, BRANCH_COLOR, fmtMoney, fmtMoneyShort, MONTH_NAMES, MONTH_NAMES_FULL } from '@/lib/dataHelpers';

// Límite real de Firebase Storage para estos adjuntos (ver storage.rules): 8MB
// por archivo. Ya no aplica el tope de 700KB de cuando se guardaban como
// base64 dentro del documento de Firestore.
const MAX_FILE_BYTES = 8 * 1024 * 1024;

async function uploadAttachment(file, branch) {
  const path = `publicidad/${branch}/${Date.now()}-${file.name}`;
  const fileRef = ref(storage, path);
  await uploadBytes(fileRef, file, { contentType: file.type });
  const src = await getDownloadURL(fileRef);
  return { src, name: file.name, path, type: file.type };
}

// Los adjuntos viejos son solo el data URL en base64 (string, o {src,name}
// sin `path`); los nuevos son {src,name,path,type} con la URL de Storage.
function photoSrc(p) { return typeof p === 'string' ? p : p?.src; }
function photoName(p) { return typeof p === 'string' ? '' : (p?.name || ''); }
function isPdf(p) {
  if (typeof p !== 'object' || !p) return (photoSrc(p) || '').startsWith('data:application/pdf');
  if (p.type) return p.type === 'application/pdf';
  return (p.src || '').startsWith('data:application/pdf') || /\.pdf(\?|$)/i.test(p.src || '');
}

// Chrome (y otros) bloquean o dejan en blanco la navegación directa de una
// pestaña nueva a una URL "data:" grande. Convertirla a un blob: sí se abre
// bien. Los adjuntos nuevos ya son una URL https normal de Storage, así que
// se abren directo sin necesidad de este rodeo.
function openAttachment(p) {
  const src = photoSrc(p);
  if (!src) return;
  if (!src.startsWith('data:')) { window.open(src, '_blank'); return; }
  try {
    const [meta, base64] = src.split(',');
    const mime = meta.match(/data:(.*);base64/)?.[1] || 'application/octet-stream';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    window.open(blobUrl, '_blank');
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  } catch (err) {
    window.open(src, '_blank');
  }
}

// Punto de partida de sugerencias para el campo "Medio" — no es una lista
// cerrada: cualquier registro (manual o leído por IA) puede traer un medio
// nuevo, que a partir de ahí también queda sugerido para los próximos.
const MEDIOS_BASE = ['Facebook', 'Instagram', 'TikTok', 'Google Ads', 'Volantes / impresos', 'Radio'];

function monthKey(fecha) { return fecha ? fecha.slice(0, 7) : '—'; }
function yearKey(fecha) { return fecha ? fecha.slice(0, 4) : '—'; }
function monthKeyLabel(key) {
  if (key === '—') return 'Sin fecha';
  const [y, m] = key.split('-');
  return `${MONTH_NAMES_FULL[parseInt(m, 10) - 1]} ${y}`;
}
function monthKeyShort(key) {
  if (key === '—') return 'Sin fecha';
  const [y, m] = key.split('-');
  return `${MONTH_NAMES[parseInt(m, 10) - 1]}'${y.slice(2)}`;
}

export default function PublicidadPage() {
  const { isAdmin, getIdToken } = useAuth();
  const { publicidad, pendientes, addPublicidad, deletePublicidad, addPendiente, togglePendiente, deletePendiente } = useData();

  const [filterBranch, setFilterBranch] = useState('__ALL__');
  // "branches" (array) en vez de una sola sucursal: a veces una misma
  // factura/comprobante cubre varias sucursales a la vez (ej. un carro valla
  // que recorre Barranquilla Y Cartagena) y hay que repartir el costo entre
  // ellas en vez de cargarlo completo a una sola.
  const [form, setForm] = useState({ branches: [BRANCHES[0]], fecha: '', medio: '', costo: '', desc: '' });
  const [splits, setSplits] = useState({}); // { [sucursal]: 'costo en texto' } — solo se usa si hay más de una sucursal elegida
  const [files, setFiles] = useState([]);
  const [uploadedFiles, setUploadedFiles] = useState([]); // ya subidos a Storage, listos para guardar con el registro
  const [uploading, setUploading] = useState(false);
  const [extrayendo, setExtrayendo] = useState(false);
  const [errorExtraccion, setErrorExtraccion] = useState('');

  function toggleBranch(b) {
    setForm((f) => {
      const yaEstaba = f.branches.includes(b);
      const branches = yaEstaba ? f.branches.filter((x) => x !== b) : [...f.branches, b];
      return { ...f, branches: branches.length ? branches : f.branches }; // siempre debe quedar al menos una
    });
  }

  const costoTotalNum = parseFloat(form.costo) || 0;
  const divisionPartesIguales = form.branches.length > 1 ? Math.round(costoTotalNum / form.branches.length) : 0;
  function splitValue(b) { return splits[b] !== undefined ? splits[b] : String(divisionPartesIguales); }
  function setSplitValue(b, v) { setSplits((s) => ({ ...s, [b]: v })); }
  const sumaSplits = form.branches.reduce((s, b) => s + (parseFloat(splitValue(b)) || 0), 0);

  /**
   * Sube de una vez el PDF/comprobante elegido (así ya queda listo para
   * guardarlo con el registro) y le pide a la IA que lea fecha, medio, costo
   * y descripción — la sucursal la sigue eligiendo la persona a mano, porque
   * el archivo no siempre la deja clara.
   */
  async function handleFilesChange(e) {
    const elegidos = Array.from(e.target.files);
    setFiles(elegidos);
    setUploadedFiles([]);
    setErrorExtraccion('');
    if (elegidos.length === 0) return;

    const tooBig = elegidos.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) { setErrorExtraccion(`"${tooBig.name}" pesa demasiado (máx. 8MB por archivo).`); return; }

    setExtrayendo(true);
    try {
      const subidos = [];
      for (const file of elegidos) subidos.push(await uploadAttachment(file, form.branches.join('-')));
      setUploadedFiles(subidos);

      const extraibles = subidos.filter((f) => f.type === 'application/pdf' || f.type?.startsWith('image/'));
      if (extraibles.length > 0) {
        const token = await getIdToken();
        const res = await fetch('/api/extraer-publicidad', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ urls: extraibles.map((f) => f.src) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'No se pudo leer el archivo.');
        const ex = data.extraido;
        setForm((f) => ({
          ...f,
          fecha: ex.fecha || f.fecha,
          medio: (ex.medio || '').trim() || f.medio,
          costo: typeof ex.costo === 'number' ? String(ex.costo) : f.costo,
          desc: ex.descripcion || f.desc,
        }));
      }
    } catch (err) {
      setErrorExtraccion('No se pudo extraer la información automáticamente: ' + err.message + ' — puedes llenar los campos a mano.');
    } finally {
      setExtrayendo(false);
    }
  }
  const [pendForm, setPendForm] = useState({ texto: '', branch: '', fecha: '' });
  const [histView, setHistView] = useState('total'); // 'total' | 'anio' | 'mes'

  const curMonthKey = new Date().toISOString().slice(0, 7);
  const totalMes = publicidad.filter((p) => monthKey(p.fecha) === curMonthKey).reduce((s, p) => s + (p.costo || 0), 0);
  const totalHistorico = publicidad.reduce((s, p) => s + (p.costo || 0), 0);
  const countMes = publicidad.filter((p) => monthKey(p.fecha) === curMonthKey).length;
  const pendientesAbiertos = pendientes.filter((p) => !p.done).length;

  const histPorSucursal = useMemo(() => {
    const porBranch = BRANCHES.map((b) => ({
      branch: b,
      total: publicidad.filter((p) => p.branch === b).reduce((s, p) => s + (p.costo || 0), 0),
    }));
    return porBranch.sort((a, b) => b.total - a.total);
  }, [publicidad]);

  const keys = useMemo(() => [...new Set(publicidad.map((p) => monthKey(p.fecha)))].sort(), [publicidad]);
  const yearKeys = useMemo(() => [...new Set(publicidad.map((p) => yearKey(p.fecha)))].sort(), [publicidad]);

  // Misma tabla de "Gasto histórico por sucursal", pero desglosada por año o
  // por mes en vez de un único acumulado: una columna por período, más el
  // total de la sucursal y el total de cada período al pie.
  const histMatrix = useMemo(() => {
    if (histView === 'total') return null;
    const periodKeys = histView === 'anio' ? yearKeys : keys;
    const periodKeyFn = histView === 'anio' ? yearKey : monthKey;
    const rows = BRANCHES.map((b) => {
      const porPeriodo = periodKeys.map((k) => publicidad.filter((p) => p.branch === b && periodKeyFn(p.fecha) === k).reduce((s, p) => s + (p.costo || 0), 0));
      return { branch: b, porPeriodo, total: porPeriodo.reduce((s, v) => s + v, 0) };
    });
    const totales = periodKeys.map((_, i) => rows.reduce((s, r) => s + r.porPeriodo[i], 0));
    return { periodKeys, rows, totales, labelFn: histView === 'anio' ? (k) => (k === '—' ? 'Sin fecha' : k) : monthKeyShort };
  }, [publicidad, histView, yearKeys, keys]);

  // Sugerencias del campo "Medio": la lista base + cualquier medio ya usado
  // en registros existentes, para que los nombres nuevos (de la IA o
  // escritos a mano) se reusen en vez de crear uno distinto cada vez.
  const mediosSugeridos = useMemo(
    () => [...new Set([...MEDIOS_BASE, ...publicidad.map((p) => p.medio).filter(Boolean)])].sort((a, b) => a.localeCompare(b, 'es')),
    [publicidad]
  );

  const datasets = BRANCHES.map((b) => ({
    label: b, backgroundColor: BRANCH_COLOR[b],
    data: keys.map((k) => publicidad.filter((p) => p.branch === b && monthKey(p.fecha) === k).reduce((s, p) => s + (p.costo || 0), 0)),
  }));

  async function handleAddPub(e) {
    e.preventDefault();
    if (!form.fecha) { alert('Elige la fecha en que se hizo la publicidad.'); return; }
    if (!form.medio.trim()) { alert('Escribe el medio (ej. Facebook, Patrocinio de evento…).'); return; }

    setUploading(true);
    try {
      const desc = form.desc.trim();
      // Los archivos ya se subieron a Storage en handleFilesChange (para
      // poder extraerles los datos); aquí solo se guarda el registro — uno
      // por sucursal cuando la factura/comprobante cubre varias a la vez,
      // cada uno con su parte del costo (igual o ajustada a mano) y una nota
      // de con cuáles otras sucursales se compartió.
      if (form.branches.length === 1) {
        await addPublicidad({
          branch: form.branches[0], fecha: form.fecha, medio: form.medio.trim(),
          costo: costoTotalNum, desc, photos: uploadedFiles,
        });
      } else {
        for (const b of form.branches) {
          const otras = form.branches.filter((x) => x !== b).join(', ');
          await addPublicidad({
            branch: b, fecha: form.fecha, medio: form.medio.trim(),
            costo: parseFloat(splitValue(b)) || 0,
            desc: desc + (desc ? ' ' : '') + `· factura compartida con ${otras}`,
            photos: uploadedFiles,
          });
        }
      }
      setForm({ branches: form.branches, fecha: '', medio: '', costo: '', desc: '' });
      setSplits({});
      setFiles([]);
      setUploadedFiles([]);
      setErrorExtraccion('');
    } catch (err) {
      alert('No se pudo guardar el registro: ' + err.message);
    } finally {
      setUploading(false);
    }
  }

  async function handleAddPend(e) {
    e.preventDefault();
    if (!pendForm.texto.trim()) return;
    await addPendiente({ texto: pendForm.texto.trim(), branch: pendForm.branch, fecha: pendForm.fecha });
    setPendForm({ texto: '', branch: pendForm.branch, fecha: '' });
  }

  const list = publicidad
    .slice()
    .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
    .filter((p) => filterBranch === '__ALL__' || p.branch === filterBranch);

  const pendList = pendientes.slice().sort((a, b) => (a.done - b.done) || (a.fecha || '9999').localeCompare(b.fecha || '9999'));

  function handleExportExcel() {
    const historial = list.map((p) => ({
      Fecha: p.fecha || '', Sucursal: p.branch || '', Medio: p.medio || '',
      Costo: p.costo || 0, Descripción: p.desc || '', Fotos: p.photos?.length || 0,
    }));
    const resumenMensual = keys.map((k) => {
      const row = { Mes: monthKeyLabel(k) };
      let total = 0;
      for (const b of BRANCHES) {
        const v = publicidad.filter((p) => p.branch === b && monthKey(p.fecha) === k).reduce((s, p) => s + (p.costo || 0), 0);
        row[b] = v;
        total += v;
      }
      row.Total = total;
      return row;
    });

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(historial), 'Historial');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resumenMensual), 'Resumen mensual');

    const sucursalTag = filterBranch === '__ALL__' ? 'todas-sucursales' : filterBranch.toLowerCase();
    XLSX.writeFile(wb, `publicidad_${sucursalTag}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  return (
    <div>
      <div className="topbar">
        <div><h1>Publicidad y pendientes</h1><p>Registra qué días se hizo publicidad, adjunta las fotos, controla el gasto del mes y lleva tus pendientes</p></div>
      </div>

      {!isAdmin && (
        <div className="readonly-banner">
          Tu rol es de <b>solo lectura</b>: puedes ver todos los registros y el gasto, pero agregar, editar o eliminar solo lo puede hacer un administrador.
        </div>
      )}

      <div className="kpi-row">
        <div className="kpi"><div className="label">Gastado este mes</div><div className="value">{fmtMoney(totalMes)}</div></div>
        <div className="kpi"><div className="label">Gastado histórico</div><div className="value">{fmtMoney(totalHistorico)}</div></div>
        <div className="kpi"><div className="label">Publicaciones este mes</div><div className="value">{countMes}</div></div>
        <div className="kpi"><div className="label">Pendientes abiertos</div><div className="value">{pendientesAbiertos}</div></div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>Gasto histórico acumulado por sucursal</h3>
          <div className="btn-group">
            <button className={`btn-toggle${histView === 'total' ? ' active' : ''}`} type="button" onClick={() => setHistView('total')}>Total</button>
            <button className={`btn-toggle${histView === 'anio' ? ' active' : ''}`} type="button" onClick={() => setHistView('anio')}>Año a año</button>
            <button className={`btn-toggle${histView === 'mes' ? ' active' : ''}`} type="button" onClick={() => setHistView('mes')}>Mes a mes</button>
          </div>
        </div>
        {totalHistorico === 0 ? (
          <div className="empty-note">Aún no hay gastos registrados.</div>
        ) : histView === 'total' ? (
          <div style={{ overflowX: 'auto' }}>
            <table>
              <thead><tr><th style={{ textAlign: 'left' }}>Sucursal</th><th>Acumulado histórico</th><th>% del total</th></tr></thead>
              <tbody>
                {histPorSucursal.map((r) => (
                  <tr key={r.branch}>
                    <td className="name"><span className="tag-dot" style={{ background: BRANCH_COLOR[r.branch] }} />{r.branch}</td>
                    <td>{fmtMoney(r.total)}</td>
                    <td>{totalHistorico ? ((r.total / totalHistorico) * 100).toFixed(1) : '0.0'}%</td>
                  </tr>
                ))}
                <tr>
                  <td className="name" style={{ fontWeight: 700 }}>Total</td>
                  <td style={{ fontWeight: 700 }}>{fmtMoney(totalHistorico)}</td>
                  <td style={{ fontWeight: 700 }}>100%</td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left' }}>Sucursal</th>
                  {histMatrix.periodKeys.map((k) => <th key={k}>{histMatrix.labelFn(k)}</th>)}
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {histMatrix.rows.map((r) => (
                  <tr key={r.branch}>
                    <td className="name"><span className="tag-dot" style={{ background: BRANCH_COLOR[r.branch] }} />{r.branch}</td>
                    {r.porPeriodo.map((v, i) => <td key={histMatrix.periodKeys[i]}>{v ? fmtMoney(v) : '—'}</td>)}
                    <td style={{ fontWeight: 700 }}>{fmtMoney(r.total)}</td>
                  </tr>
                ))}
                <tr>
                  <td className="name" style={{ fontWeight: 700 }}>Total</td>
                  {histMatrix.totales.map((v, i) => <td key={histMatrix.periodKeys[i]} style={{ fontWeight: 700 }}>{fmtMoney(v)}</td>)}
                  <td style={{ fontWeight: 700 }}>{fmtMoney(totalHistorico)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>

      {isAdmin && (
        <div className="panel">
          <div className="panel-head"><h3>Nuevo registro de publicidad</h3></div>
          <form onSubmit={handleAddPub} className="form-grid">
            <div className="fg-span2">
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>
                Sucursal(es) — elige varias si la factura/comprobante es compartido
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {BRANCHES.map((b) => (
                  <button
                    key={b} type="button" onClick={() => toggleBranch(b)}
                    className={`btn-toggle${form.branches.includes(b) ? ' active' : ''}`}
                    style={{ border: `1px solid ${form.branches.includes(b) ? 'var(--gold)' : 'var(--border)'}` }}
                  >
                    {b}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>Fecha</div>
              <input type="date" value={form.fecha} onChange={(e) => setForm({ ...form, fecha: e.target.value })} style={{ width: '100%' }} />
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>Medio</div>
              <input
                type="text" list="medios-sugeridos" placeholder="Ej: Facebook, Patrocinio de evento…"
                value={form.medio} onChange={(e) => setForm({ ...form, medio: e.target.value })} style={{ width: '100%' }}
              />
              <datalist id="medios-sugeridos">
                {mediosSugeridos.map((m) => <option key={m} value={m} />)}
              </datalist>
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>
                {form.branches.length > 1 ? 'Costo total' : 'Costo'}
              </div>
              <input type="number" step="any" placeholder="0" value={form.costo} onChange={(e) => setForm({ ...form, costo: e.target.value })} style={{ width: '100%' }} />
            </div>
            <div className="fg-span2">
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>Descripción</div>
              <input type="text" placeholder="Ej: promo de julio" value={form.desc} onChange={(e) => setForm({ ...form, desc: e.target.value })} style={{ width: '100%' }} />
            </div>
            {form.branches.length > 1 && (
              <div className="fg-span5" style={{ background: 'var(--surface-2)', borderRadius: 8, padding: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-dimmer)' }}>
                    Costo total dividido entre {form.branches.length} sucursales — ajusta cada valor si no es en partes iguales
                  </div>
                  <button type="button" className="btn-outline" onClick={() => setSplits({})} style={{ fontSize: 11, padding: '4px 10px' }}>
                    Dividir en partes iguales
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {form.branches.map((b) => (
                    <div key={b}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-dimmer)', marginBottom: 4 }}>{b}</div>
                      <input
                        type="number" step="any" value={splitValue(b)} onChange={(e) => setSplitValue(b, e.target.value)}
                        style={{ width: 130 }}
                      />
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: sumaSplits !== costoTotalNum ? 'var(--gold-light)' : 'var(--text-dimmer)', marginTop: 8 }}>
                  Suma de la división: {fmtMoney(sumaSplits)}{sumaSplits !== costoTotalNum && ` (el costo total es ${fmtMoney(costoTotalNum)})`}
                </div>
              </div>
            )}
            <div className="fg-span5">
              <div style={{ fontSize: 11, color: 'var(--text-dimmer)', marginBottom: 5 }}>
                Factura/comprobante de pago (PDF o foto, máx. 8MB por archivo) — se leen solos con IA
              </div>
              <input type="file" accept="image/*,application/pdf" multiple onChange={handleFilesChange} disabled={extrayendo} style={{ fontSize: 11.5, color: 'var(--text-dim)' }} />
              {extrayendo && <div style={{ fontSize: 12, color: 'var(--gold-light)', marginTop: 6 }}>Leyendo el archivo y llenando fecha, medio, costo y descripción…</div>}
              {errorExtraccion && <div className="login-error" style={{ marginTop: 6 }}>{errorExtraccion}</div>}
            </div>
            <button className="btn" type="submit" disabled={uploading || extrayendo}>{uploading ? 'Guardando…' : '+ Agregar'}</button>
          </form>
        </div>
      )}

      <div className="panel">
        <div className="panel-head"><h3>Gasto en publicidad por mes</h3></div>
        <ChartCanvas
          height={90}
          config={{
            type: 'bar',
            data: { labels: keys.map(monthKeyLabel), datasets },
            options: {
              plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => c.dataset.label + ': ' + fmtMoney(c.raw) } } },
              scales: { x: { stacked: true }, y: { stacked: true, ticks: { callback: (v) => fmtMoneyShort(v) } } },
            },
          }}
        />
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>Historial de gastos</h3>
            <p style={{ margin: '2px 0 0', fontSize: 11.5, color: 'var(--text-dimmer)' }}>
              {list.length} {list.length === 1 ? 'registro' : 'registros'} · {fmtMoney(list.reduce((s, p) => s + (p.costo || 0), 0))}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <select value={filterBranch} onChange={(e) => setFilterBranch(e.target.value)}>
              <option value="__ALL__">Todas las sucursales</option>
              {BRANCHES.map((b) => <option key={b}>{b}</option>)}
            </select>
            <button className="btn-outline" type="button" onClick={handleExportExcel} disabled={list.length === 0}>
              ⭳ Descargar Excel
            </button>
          </div>
        </div>
        {list.length === 0 ? (
          <div className="empty-note">Aún no hay registros de publicidad{isAdmin ? '. Agrega el primero arriba.' : '.'}</div>
        ) : (
          list.map((p) => (
            <div className="alert-card sev-low" key={p.id} style={{ borderLeftColor: BRANCH_COLOR[p.branch] }}>
              <div style={{ flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                  <div>
                    <div className="alert-title"><span className="tag-dot" style={{ background: BRANCH_COLOR[p.branch] }} />{p.fecha} · {p.branch} · {p.medio}</div>
                    <div className="alert-desc">{p.desc || '(sin descripción)'} — {fmtMoney(p.costo)}</div>
                  </div>
                  {isAdmin && <button className="btn-outline" onClick={() => deletePublicidad(p.id, p.photos)}>Eliminar</button>}
                </div>
                {p.photos?.length > 0 && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                    {p.photos.map((item, i) => {
                      const name = photoName(item);
                      const title = name || (isPdf(item) ? 'PDF sin nombre (adjunto antes de esta actualización)' : 'Ver foto');
                      return isPdf(item) ? (
                        <div key={i} onClick={() => openAttachment(item)} title={title}
                          style={{
                            width: 68, borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer',
                            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                            gap: 2, background: 'var(--surface-2)', padding: '8px 4px',
                          }}>
                          <span style={{ fontSize: 18, color: 'var(--red)' }}>📄</span>
                          <span style={{
                            fontSize: 9, fontWeight: 600, color: 'var(--text-dim)', width: '100%',
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center',
                          }}>
                            {name || 'PDF'}
                          </span>
                        </div>
                      ) : (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={i} src={photoSrc(item)} alt={name} title={title} onClick={() => openAttachment(item)}
                          style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer' }} />
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="panel">
        <div className="panel-head"><h3>Pendientes</h3></div>
        {isAdmin && (
          <form onSubmit={handleAddPend} style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
            <select value={pendForm.branch} onChange={(e) => setPendForm({ ...pendForm, branch: e.target.value })} style={{ minWidth: 150 }}>
              <option value="">General</option>
              {BRANCHES.map((b) => <option key={b}>{b}</option>)}
            </select>
            <input type="text" placeholder="¿Qué falta por hacer?" value={pendForm.texto} onChange={(e) => setPendForm({ ...pendForm, texto: e.target.value })} style={{ flex: 1, minWidth: 200 }} />
            <input type="date" value={pendForm.fecha} onChange={(e) => setPendForm({ ...pendForm, fecha: e.target.value })} />
            <button className="btn" type="submit">+ Agregar pendiente</button>
          </form>
        )}
        {pendList.length === 0 ? (
          <div className="empty-note">No hay pendientes registrados.</div>
        ) : (
          pendList.map((p) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 4px', borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
              <input type="checkbox" checked={!!p.done} disabled={!isAdmin} onChange={() => togglePendiente(p.id, !p.done)} style={{ width: 16, height: 16, accentColor: 'var(--gold)' }} />
              <div style={{ flex: 1, fontSize: 13, textDecoration: p.done ? 'line-through' : 'none', color: p.done ? 'var(--text-dimmer)' : 'var(--text)' }}>
                {p.texto} {p.branch && <span className="pill neu">{p.branch}</span>} {p.fecha && <span style={{ color: 'var(--text-dimmer)', fontSize: 11.5 }}> · vence {p.fecha}</span>}
              </div>
              {isAdmin && <button className="btn-outline" onClick={() => deletePendiente(p.id)}>Eliminar</button>}
            </div>
          ))
        )}
      </div>
    </div>
  );
}