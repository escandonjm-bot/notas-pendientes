/* Conector MCP de "Notas y pendientes" para el chat de Claude (claude.ai y la app del celular).
 *
 * Es un Cloudflare Worker de un solo archivo, sin dependencias: se pega tal cual en el editor web
 * de Cloudflare (no hace falta Node ni instalar nada). Hace tres cosas:
 *   1. Habla MCP (JSON-RPC sobre HTTP, "streamable HTTP" sin streaming) en /mcp, con las mismas
 *      operaciones que claude/np.py: ver la estructura, listar pendientes, agregar, tildar, etc.
 *   2. Pide autorización OAuth 2.1 (lo que exige claude.ai para un conector): al conectarlo por
 *      primera vez se abre una página que pide la frase secreta del dueño. Sin esa frase no entra nadie.
 *   3. Lee y escribe en Firestore con la cuenta de servicio, siempre bajo usuarios/<UID>/.
 *
 * Configuración en Cloudflare (ver conector/LEEME.md):
 *   - KV namespace enlazado como NP_KV (guarda clientes, códigos y tokens de OAuth).
 *   - Secretos: CLAVE_SA (el JSON de la cuenta de servicio, entero), UID (el usuario dueño de las
 *     notas) y FRASE (la frase secreta para autorizar el conector).
 *
 * El formato de los datos es el mismo de la app (ver LEEME.md del repo). Cada cambio a una nota se
 * guarda con la condición de que nadie la haya cambiado desde que se leyó; si cambió, se vuelve a leer
 * y se reintenta, así no se pisa lo que se esté editando desde el teléfono.
 */

const VERSION = '1.0.0';
const COLORES = ['#2563eb', '#e11d48', '#16a34a', '#f59e0b', '#7c3aed', '#0891b2', '#db2777', '#78716c'];
const DURACION_ACCESO = 3600;            // segundos que vale un token de acceso
const DURACION_RENOVACION = 90 * 86400;  // segundos que vale un token de renovación
const MAX_INTENTOS = 8;                  // intentos de frase fallidos por IP cada 15 minutos

export default {
  async fetch(req, env) {
    try {
      return await atender(req, env);
    } catch (e) {
      return json({ error: 'server_error', error_description: String(e && e.message || e) }, 500);
    }
  },
};

async function atender(req, env) {
  const url = new URL(req.url), ruta = url.pathname, origen = url.origin;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
  if (ruta === '/' && req.method === 'GET') return texto('Conector MCP de Notas y pendientes. Usar ' + origen + '/mcp');
  if (ruta.startsWith('/.well-known/oauth-protected-resource'))
    return json({ resource: origen + '/mcp', authorization_servers: [origen], bearer_methods_supported: ['header'] });
  if (ruta.startsWith('/.well-known/oauth-authorization-server')) return json(metadatosOAuth(origen));
  if (ruta === '/register' && req.method === 'POST') return registrar(req, env);
  if (ruta === '/authorize') return autorizar(req, env, url);
  if (ruta === '/token' && req.method === 'POST') return emitirToken(req, env);
  if (ruta === '/mcp') return mcp(req, env, origen);
  return json({ error: 'not_found' }, 404);
}

/* ====================== OAuth 2.1 (mínimo, con PKCE) ====================== */

function metadatosOAuth(origen) {
  return {
    issuer: origen,
    authorization_endpoint: origen + '/authorize',
    token_endpoint: origen + '/token',
    registration_endpoint: origen + '/register',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['notas'],
  };
}

// Registro dinámico de clientes (RFC 7591): claude.ai se registra solo la primera vez.
async function registrar(req, env) {
  const d = await req.json().catch(() => ({}));
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter(u => typeof u === 'string' && /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u)) : [];
  if (!uris.length) return json({ error: 'invalid_redirect_uri' }, 400);
  const cliente = { client_id: 'c_' + aleatorio(16), redirect_uris: uris, client_name: String(d.client_name || 'cliente').slice(0, 100), creado: Date.now() };
  await env.NP_KV.put('cliente:' + cliente.client_id, JSON.stringify(cliente));
  return json({ ...cliente, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, 201);
}

async function autorizar(req, env, url) {
  const p = req.method === 'POST' ? Object.fromEntries(await req.formData()) : Object.fromEntries(url.searchParams);
  const cliente = p.client_id && JSON.parse(await env.NP_KV.get('cliente:' + p.client_id) || 'null');
  if (!cliente) return pagina('Conector desconocido', '<p>Este conector no está registrado. Volvé a agregarlo desde Claude.</p>', 400);
  if (!cliente.redirect_uris.includes(p.redirect_uri)) return pagina('Dirección no válida', '<p>La dirección de vuelta no coincide con la registrada.</p>', 400);
  if (p.response_type !== 'code' || p.code_challenge_method !== 'S256' || !p.code_challenge)
    return volverConError(p, 'invalid_request');
  if (req.method === 'GET') return formularioFrase(p, cliente, '');

  // POST: se verificó la frase.
  const ip = req.headers.get('CF-Connecting-IP') || 'x', kIntentos = 'intentos:' + ip;
  const intentos = Number(await env.NP_KV.get(kIntentos) || 0);
  if (intentos >= MAX_INTENTOS) return pagina('Demasiados intentos', '<p>Esperá 15 minutos y probá de nuevo.</p>', 429);
  if (!(await iguales(String(p.frase || ''), String(env.FRASE || '')))) {
    await env.NP_KV.put(kIntentos, String(intentos + 1), { expirationTtl: 900 });
    return formularioFrase(p, cliente, 'La frase no es correcta.');
  }
  if (p.decision !== 'permitir') return volverConError(p, 'access_denied');
  const codigo = aleatorio(32);
  await env.NP_KV.put('codigo:' + codigo, JSON.stringify({ client_id: cliente.client_id, redirect_uri: p.redirect_uri, desafio: p.code_challenge }), { expirationTtl: 600 });
  const vuelta = new URL(p.redirect_uri);
  vuelta.searchParams.set('code', codigo);
  if (p.state) vuelta.searchParams.set('state', p.state);
  return Response.redirect(vuelta.toString(), 302);
}

function volverConError(p, error) {
  const vuelta = new URL(p.redirect_uri);
  vuelta.searchParams.set('error', error);
  if (p.state) vuelta.searchParams.set('state', p.state);
  return Response.redirect(vuelta.toString(), 302);
}

function formularioFrase(p, cliente, mensaje) {
  const ocultos = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'response_type', 'scope', 'resource']
    .filter(k => p[k] != null).map(k => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('');
  return pagina('Autorizar acceso a tus notas', `
    <p><b>${esc(cliente.client_name)}</b> pide permiso para leer y modificar tus notas y pendientes.</p>
    <form method="post">${ocultos}
      <label>Frase secreta<input type="password" name="frase" autocomplete="current-password" autofocus required></label>
      ${mensaje ? `<p class="mal">${esc(mensaje)}</p>` : ''}
      <div class="fila"><button name="decision" value="permitir" class="pri">Permitir</button><button name="decision" value="rechazar">Rechazar</button></div>
    </form>`);
}

async function emitirToken(req, env) {
  const p = (req.headers.get('content-type') || '').includes('json') ? await req.json() : Object.fromEntries(await req.formData());
  if (p.grant_type === 'authorization_code') {
    const k = 'codigo:' + p.code, c = JSON.parse(await env.NP_KV.get(k) || 'null');
    if (!c) return json({ error: 'invalid_grant' }, 400);
    await env.NP_KV.delete(k); // un código se usa una sola vez
    if (c.client_id !== p.client_id || c.redirect_uri !== p.redirect_uri) return json({ error: 'invalid_grant' }, 400);
    if (await sha256b64url(String(p.code_verifier || '')) !== c.desafio) return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
    return json(await nuevosTokens(env, c.client_id));
  }
  if (p.grant_type === 'refresh_token') {
    const k = 'renovar:' + p.refresh_token, r = JSON.parse(await env.NP_KV.get(k) || 'null');
    if (!r || (p.client_id && r.client_id !== p.client_id)) return json({ error: 'invalid_grant' }, 400);
    await env.NP_KV.delete(k); // rotación: cada token de renovación sirve una vez
    return json(await nuevosTokens(env, r.client_id));
  }
  return json({ error: 'unsupported_grant_type' }, 400);
}

async function nuevosTokens(env, client_id) {
  const acceso = aleatorio(32), renovar = aleatorio(32);
  await env.NP_KV.put('acceso:' + acceso, JSON.stringify({ client_id }), { expirationTtl: DURACION_ACCESO });
  await env.NP_KV.put('renovar:' + renovar, JSON.stringify({ client_id }), { expirationTtl: DURACION_RENOVACION });
  return { access_token: acceso, token_type: 'Bearer', expires_in: DURACION_ACCESO, refresh_token: renovar, scope: 'notas' };
}

/* ====================== MCP ====================== */

async function mcp(req, env, origen) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || !(await env.NP_KV.get('acceso:' + token))) {
    return new Response(JSON.stringify({ error: 'invalid_token' }), {
      status: 401,
      headers: { ...cors(), 'content-type': 'application/json', 'WWW-Authenticate': `Bearer resource_metadata="${origen}/.well-known/oauth-protected-resource"` },
    });
  }
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { ...cors(), Allow: 'POST' } });
  const cuerpo = await req.json().catch(() => null);
  if (!cuerpo) return json(rpcError(null, -32700, 'JSON inválido'), 400);
  const lote = Array.isArray(cuerpo) ? cuerpo : [cuerpo];
  const respuestas = [];
  for (const m of lote) {
    const r = await rpc(m, env);
    if (r) respuestas.push(r);
  }
  if (!respuestas.length) return new Response(null, { status: 202, headers: cors() });
  return json(Array.isArray(cuerpo) ? respuestas : respuestas[0]);
}

async function rpc(m, env) {
  const id = m.id;
  if (m.method && m.method.startsWith('notifications/')) return null;
  if (m.method === 'initialize') {
    return rpcOk(id, {
      protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'notas-pendientes', version: VERSION },
      instructions: INSTRUCCIONES,
    });
  }
  if (m.method === 'ping') return rpcOk(id, {});
  if (m.method === 'tools/list') return rpcOk(id, { tools: HERRAMIENTAS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
  if (m.method === 'tools/call') {
    const h = HERRAMIENTAS.find(x => x.name === (m.params && m.params.name));
    if (!h) return rpcError(id, -32602, 'Herramienta desconocida');
    try {
      const salida = await h.hacer(new Notas(env), (m.params && m.params.arguments) || {});
      return rpcOk(id, { content: [{ type: 'text', text: salida }] });
    } catch (e) {
      return rpcOk(id, { content: [{ type: 'text', text: (e instanceof Aviso ? '' : 'Error: ') + (e && e.message || String(e)) }], isError: true });
    }
  }
  return id === undefined ? null : rpcError(id, -32601, 'Método no soportado: ' + m.method);
}

const rpcOk = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

const INSTRUCCIONES = `Notas y pendientes de Juan (app propia). Hay apartados (por ejemplo AESA), proyectos dentro de los
apartados, y listas de pendientes (notas con una lista). "Generales" = sin apartado. Para ubicar algo, usá
primero "estructura". Los ítems se identifican por su texto (o parte) o por su id entre corchetes.
Agregar sin indicar lista va a la lista principal del lugar ("Pendientes de <apartado>"). Borrar manda a la papelera
de la app (recuperable 30 días). No inventes apartados ni listas: si no existe, preguntá antes de crearlos.`;

const L = { type: 'string', description: 'Apartado o proyecto (nombre, o "Apartado/Proyecto"). Vacío o "Generales" = sin apartado.' };
const HERRAMIENTAS = [
  { name: 'estructura', description: 'Apartados, proyectos y listas con la cantidad de pendientes de cada una.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} }, hacer: n => n.estructura() },
  { name: 'pendientes', description: 'Lista los pendientes: todos, los de un apartado/proyecto, o los de una lista.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { en: L, lista: { type: 'string', description: 'Título (o parte) o id de la lista' }, hechos: { type: 'boolean', description: 'Incluir los tildados' } } },
    hacer: (n, a) => n.pendientes(a) },
  { name: 'ver_nota', description: 'Contenido completo de una nota (texto, listas con sus ids, dibujos).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { nota: { type: 'string' } }, required: ['nota'] }, hacer: (n, a) => n.ver(a.nota) },
  { name: 'buscar', description: 'Busca notas que contengan un texto (en título, texto o ítems).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] }, hacer: (n, a) => n.buscar(a.texto) },
  { name: 'agregar_pendientes', description: 'Agrega uno o más pendientes a una lista. Sin "lista", va a la lista principal del lugar "en".',
    inputSchema: { type: 'object', properties: { textos: { type: 'array', items: { type: 'string' }, minItems: 1 }, lista: { type: 'string' }, en: L, bajo: { type: 'string', description: 'Ítem padre, para agregar subítems' } }, required: ['textos'] },
    hacer: (n, a) => n.agregar(a) },
  { name: 'tildar', description: 'Marca un pendiente como hecho (va a "Hechos" con la fecha).',
    inputSchema: { type: 'object', properties: { item: { type: 'string' }, lista: { type: 'string' } }, required: ['item'] }, hacer: (n, a) => n.tildar(a, true) },
  { name: 'destildar', description: 'Vuelve un ítem tildado a pendiente.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' }, lista: { type: 'string' } }, required: ['item'] }, hacer: (n, a) => n.tildar(a, false) },
  { name: 'editar_pendiente', description: 'Cambia el texto de un ítem.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' }, texto: { type: 'string' } }, required: ['item', 'texto'] }, hacer: (n, a) => n.editar(a) },
  { name: 'borrar_pendiente', description: 'Manda un ítem (con sus subítems) a la papelera de la app; se recupera durante 30 días.', annotations: { destructiveHint: true },
    inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] }, hacer: (n, a) => n.borrar(a.item) },
  { name: 'nueva_lista', description: 'Crea una lista de pendientes en un apartado o proyecto.',
    inputSchema: { type: 'object', properties: { titulo: { type: 'string' }, en: L, items: { type: 'array', items: { type: 'string' } } }, required: ['titulo'] }, hacer: (n, a) => n.nuevaLista(a) },
  { name: 'nueva_nota', description: 'Crea una nota con texto y, opcionalmente, una lista.',
    inputSchema: { type: 'object', properties: { titulo: { type: 'string' }, en: L, texto: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, required: ['titulo'] }, hacer: (n, a) => n.nuevaNota(a) },
  { name: 'escribir_en_nota', description: 'Agrega un párrafo de texto al final de una nota.',
    inputSchema: { type: 'object', properties: { nota: { type: 'string' }, texto: { type: 'string' } }, required: ['nota', 'texto'] }, hacer: (n, a) => n.escribir(a) },
  { name: 'enlazar', description: 'Pone en un pendiente un enlace "→ Ver nota" a otra nota.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' }, nota: { type: 'string' } }, required: ['item', 'nota'] }, hacer: (n, a) => n.enlazar(a) },
  { name: 'mover_nota', description: 'Mueve una nota o lista a otro apartado o proyecto.',
    inputSchema: { type: 'object', properties: { nota: { type: 'string' }, en: L }, required: ['nota', 'en'] }, hacer: (n, a) => n.mover(a) },
  { name: 'nuevo_apartado', description: 'Crea un apartado (solo si Juan lo pidió).',
    inputSchema: { type: 'object', properties: { nombre: { type: 'string' } }, required: ['nombre'] }, hacer: (n, a) => n.nuevoApartado(a.nombre) },
  { name: 'nuevo_proyecto', description: 'Crea un proyecto dentro de un apartado (solo si Juan lo pidió).',
    inputSchema: { type: 'object', properties: { nombre: { type: 'string' }, en: { type: 'string', description: 'Apartado' } }, required: ['nombre', 'en'] }, hacer: (n, a) => n.nuevoProyecto(a) },
];

/* ====================== Notas: lógica (misma que claude/np.py) ====================== */

class Aviso extends Error {}

class Notas {
  constructor(env) { this.fs = new Firestore(env); }

  async cargar() {
    const [apartados, proyectos, notas] = await Promise.all(['apartados', 'proyectos', 'notas'].map(c => this.fs.listar(c)));
    Object.assign(this, { apartados, proyectos, notas });
  }

  lugar(n) {
    if (n.p && this.proyectos[n.p]) { const a = this.proyectos[n.p].apartado; return [this.apartados[a] ? a : '', n.p]; }
    return [n.a && this.apartados[n.a] ? n.a : '', ''];
  }
  nombreLugar(n) {
    const [a, p] = this.lugar(n);
    return [a ? this.apartados[a].nombre : 'Generales', p ? this.proyectos[p].nombre : ''].filter(Boolean).join(' › ');
  }
  buscarLugar(texto) {
    if (!texto || ['generales', 'general', 'todo'].includes(norm(texto))) return ['', ''];
    if (texto.includes('/')) {
      const [ap, pr] = texto.split('/', 2), [a] = this.buscarLugar(ap);
      const p = elegir(Object.values(this.proyectos).filter(p => p.apartado === a && norm(p.nombre).includes(norm(pr))), pr, 'proyecto', p => p.nombre);
      return [a, p.id];
    }
    const q = norm(texto), porNombre = arr => { const ex = arr.filter(x => norm(x.nombre) === q); return ex.length ? ex : arr.filter(x => norm(x.nombre).includes(q)); };
    const aps = porNombre(Object.values(this.apartados)), prs = porNombre(Object.values(this.proyectos));
    if (aps.length && !prs.length) return [elegir(aps, texto, 'apartado', a => a.nombre).id, ''];
    if (prs.length && !aps.length) { const p = elegir(prs, texto, 'proyecto', p => p.nombre); return [p.apartado || '', p.id]; }
    if (aps.length && prs.length) {
      const ex = aps.filter(a => norm(a.nombre) === q);
      if (ex.length === 1) return [ex[0].id, ''];
      throw new Aviso(`“${texto}” coincide con apartados y proyectos; usá “Apartado/Proyecto”.`);
    }
    throw new Aviso(`No hay ningún apartado ni proyecto que se llame “${texto}”. Usá la herramienta estructura para ver los nombres.`);
  }
  enAlcance(n, a, p, soloPropias) {
    const [la, lp] = this.lugar(n);
    if (p) return lp === p;
    if (a) return la === a && (soloPropias ? !lp : true);
    return soloPropias ? !la && !lp : true;
  }
  listas() { return Object.values(this.notas).filter(n => (n.bloques || []).some(b => b.tipo === 'lista')); }
  buscarNota(texto, alcance, soloListas) {
    if (this.notas[texto]) return this.notas[texto];
    let cand = soloListas ? this.listas() : Object.values(this.notas);
    if (alcance) cand = cand.filter(n => this.enAlcance(n, alcance[0], alcance[1]));
    const q = norm(texto), ex = cand.filter(n => norm(n.titulo) === q);
    return elegir(ex.length ? ex : cand.filter(n => norm(n.titulo).includes(q)), texto, soloListas ? 'lista' : 'nota', n => `${n.titulo || 'Sin título'} (${this.nombreLugar(n)})`);
  }
  buscarItem(texto, notas, incluirHechos = true) {
    const cand = [];
    for (const n of notas || Object.values(this.notas))
      for (const b of n.bloques || []) if (b.tipo === 'lista')
        for (const [it] of recorrer(b.items || [])) {
          if (it.id === texto) return [n, it];
          if ((incluirHechos || !it.h) && norm(it.t).includes(norm(texto))) cand.push([n, it]);
        }
    const ex = cand.filter(c => norm(c[1].t) === norm(texto));
    if (ex.length === 1) return ex[0];
    return elegir(cand, texto, 'pendiente', c => `${c[1].t} [${c[1].id}] en “${c[0].titulo || 'Sin título'}”${c[1].h ? ' (hecho)' : ''}`);
  }

  async estructura() {
    await this.cargar();
    const o = [], listasEn = (a, p) => this.listas().filter(n => this.enAlcance(n, a, p, true)).sort((x, y) => (y.principal ? 1 : 0) - (x.principal ? 1 : 0) || (y.actualizado || 0) - (x.actualizado || 0));
    const linea = (n, s) => { const k = pendNota(n); o.push(`${s}· ${n.titulo || 'Sin título'} [${n.id}]${k ? ` — ${k} pendiente${k === 1 ? '' : 's'}` : ''}`); };
    o.push('Generales'); listasEn('', '').forEach(n => linea(n, '    '));
    for (const a of Object.values(this.apartados).sort((x, y) => (x.orden || 0) - (y.orden || 0) || x.nombre.localeCompare(y.nombre))) {
      o.push(`${a.nombre} [${a.id}]`); listasEn(a.id, '').forEach(n => linea(n, '    '));
      for (const p of Object.values(this.proyectos).filter(p => p.apartado === a.id).sort((x, y) => x.nombre.localeCompare(y.nombre))) {
        o.push(`  ${p.nombre} (proyecto) [${p.id}]`); listasEn(a.id, p.id).forEach(n => linea(n, '      '));
      }
    }
    const otras = Object.values(this.notas).length - this.listas().length;
    if (otras) o.push(`\n(+ ${otras} nota${otras === 1 ? '' : 's'} sin lista; usá buscar)`);
    return o.join('\n');
  }

  async pendientes({ en, lista, hechos }) {
    await this.cargar();
    const [a, p] = en ? this.buscarLugar(en) : ['', ''];
    let notas = lista ? [this.buscarNota(lista, en ? [a, p] : null, true)] : this.listas().filter(n => this.enAlcance(n, a, p) && (pendNota(n) || hechos));
    notas.sort((x, y) => this.nombreLugar(x).localeCompare(this.nombreLugar(y)) || (y.principal ? 1 : 0) - (x.principal ? 1 : 0) || (y.actualizado || 0) - (x.actualizado || 0));
    if (!notas.length) return 'No hay pendientes.';
    const o = [];
    for (const n of notas) {
      o.push(`\n${this.nombreLugar(n)} › ${n.titulo || 'Sin título'} [${n.id}]`);
      for (const b of n.bloques || []) if (b.tipo === 'lista') lineasItems(b.items || [], 0, hechos, o);
    }
    return o.join('\n').trim();
  }

  async ver(nota) {
    await this.cargar();
    const n = this.buscarNota(nota), o = [`${n.titulo || 'Sin título'} [${n.id}] — ${this.nombreLugar(n)}`];
    for (const b of n.bloques || []) {
      if (b.tipo === 'texto') o.push('\n' + (b.texto || ''));
      else if (b.tipo === 'dibujo') o.push('\n[' + (b.fondo ? 'imagen con anotaciones' : 'dibujo a mano') + ']');
      else { o.push(''); lineasItems(b.items || [], 0, true, o); }
    }
    return o.join('\n');
  }

  async buscar(texto) {
    await this.cargar();
    const q = norm(texto);
    const todo = n => norm([n.titulo, ...(n.bloques || []).flatMap(b => b.tipo === 'texto' ? [b.texto] : b.tipo === 'lista' ? [...recorrer(b.items || [])].map(([it]) => it.t) : [])].join('\n'));
    const hall = Object.values(this.notas).filter(n => todo(n).includes(q)).sort((x, y) => (y.actualizado || 0) - (x.actualizado || 0));
    return hall.length ? hall.map(n => `· ${n.titulo || 'Sin título'} [${n.id}] — ${this.nombreLugar(n)}`).join('\n') : 'Nada encontrado.';
  }

  // Lista destino: la indicada, o la principal del lugar ("Pendientes de …"), que se crea si falta.
  async destino({ lista, en }) {
    const [a, p] = en ? this.buscarLugar(en) : ['', ''];
    if (lista) return this.buscarNota(lista, en ? [a, p] : null, true).id;
    const principal = Object.values(this.notas).find(n => n.principal && this.enAlcance(n, a, p, true));
    if (principal) return principal.id;
    const nombre = p ? this.proyectos[p].nombre : a ? this.apartados[a].nombre : '';
    return this.crearNota(a, p, nombre ? 'Pendientes de ' + nombre : 'Pendientes generales', [{ id: nid(), tipo: 'lista', items: [] }], { principal: true });
  }

  async agregar({ textos, lista, en, bajo }) {
    textos = (textos || []).map(t => String(t).replace(/\n/g, ' ').trim()).filter(Boolean);
    if (!textos.length) throw new Aviso('No hay texto para agregar.');
    await this.cargar();
    // Con "bajo" y sin lista, el subítem va a la lista donde está el ítem padre.
    let notaId, padreId = '';
    if (bajo && !lista) {
      const [a, p] = en ? this.buscarLugar(en) : ['', ''];
      const [n, it] = this.buscarItem(bajo, en ? Object.values(this.notas).filter(x => this.enAlcance(x, a, p)) : null);
      notaId = n.id; padreId = it.id;
    } else {
      notaId = await this.destino({ lista, en });
      if (bajo) padreId = this.buscarItem(bajo, [this.notas[notaId]])[1].id;
    }
    const titulo = await this.fs.modificarNota(notaId, n => {
      const b = listaDe(n);
      let destino = b.items;
      if (padreId) { const padre = itemEn(n, padreId).it; destino = padre.c = padre.c || []; }
      const nuevos = textos.map(nuevoItem), vacio = destino.find(x => !x.h && !conAlgo(x) && !(x.c || []).length);
      if (vacio) vacio.t = nuevos.shift().t;
      destino.push(...nuevos); normalizar(b.items);
      return n.titulo;
    });
    return `Agregado${textos.length > 1 ? 's' : ''} a “${titulo}”: ${textos.join('; ')}`;
  }

  async tildar({ item, lista }, valor) {
    await this.cargar();
    const [n, it] = this.buscarItem(item, lista ? [this.buscarNota(lista, null, true)] : null, !valor);
    await this.fs.modificarNota(n.id, nota => { const r = itemEn(nota, it.id); marcar(r.it, valor); normalizar(r.b.items); });
    return `${valor ? 'Tildado' : 'Vuelto a pendiente'}: ${it.t} (en “${n.titulo}”)`;
  }

  async editar({ item, texto }) {
    await this.cargar();
    const [n, it] = this.buscarItem(item);
    await this.fs.modificarNota(n.id, nota => { itemEn(nota, it.id).it.t = String(texto).replace(/\n/g, ' '); });
    return `Cambiado: “${it.t}” → “${texto}”`;
  }

  async borrar(item) {
    await this.cargar();
    const [n, it] = this.buscarItem(item);
    let info;
    await this.fs.modificarNota(n.id, nota => {
      const r = itemEn(nota, it.id);
      r.arr.splice(r.arr.indexOf(r.it), 1);
      if (!r.b.items.length) r.b.items.push(nuevoItem(''));
      normalizar(r.b.items);
      info = { bloque: r.b.id, padre: r.padre ? r.padre.id : '', item: r.it, titulo: nota.titulo || '' };
    });
    await this.fs.guardar('papelera', nid(), { tipo: 'item', fecha: Date.now(), nota: n.id, ...info });
    return `A la papelera: ${it.t} (se recupera desde la app durante 30 días)`;
  }

  async nuevaLista({ titulo, en, items }) {
    await this.cargar();
    const [a, p] = en ? this.buscarLugar(en) : ['', ''];
    const its = (items || []).map(t => nuevoItem(String(t)));
    const id = await this.crearNota(a, p, titulo, [{ id: nid(), tipo: 'lista', items: its.length ? its : [nuevoItem('')] }], { lista: true });
    return `Lista “${titulo}” creada en ${this.nombreLugar({ a, p })} [${id}]`;
  }

  async nuevaNota({ titulo, en, texto, items }) {
    await this.cargar();
    const [a, p] = en ? this.buscarLugar(en) : ['', ''], bloques = [];
    if (texto) bloques.push({ id: nid(), tipo: 'texto', texto: String(texto) });
    if (items && items.length) bloques.push({ id: nid(), tipo: 'lista', items: items.map(t => nuevoItem(String(t))) });
    if (!bloques.length) bloques.push({ id: nid(), tipo: 'texto', texto: '' });
    const id = await this.crearNota(a, p, titulo, bloques);
    return `Nota “${titulo}” creada en ${this.nombreLugar({ a, p })} [${id}]`;
  }

  async escribir({ nota, texto }) {
    await this.cargar();
    const n = this.buscarNota(nota);
    await this.fs.modificarNota(n.id, x => { (x.bloques = x.bloques || []).push({ id: nid(), tipo: 'texto', texto: String(texto) }); });
    return `Texto agregado a “${n.titulo}”.`;
  }

  async enlazar({ item, nota }) {
    await this.cargar();
    const [n, it] = this.buscarItem(item), destino = this.buscarNota(nota);
    await this.fs.modificarNota(n.id, x => { itemEn(x, it.id).it.ref = destino.id; });
    return `“${it.t}” ahora tiene “→ Ver nota: ${destino.titulo}”.`;
  }

  async mover({ nota, en }) {
    await this.cargar();
    const n = this.buscarNota(nota), [a, p] = this.buscarLugar(en);
    await this.fs.modificarNota(n.id, x => { x.a = a; x.p = p; });
    return `“${n.titulo}” movida a ${this.nombreLugar({ a, p })}.`;
  }

  async nuevoApartado(nombre) {
    await this.cargar();
    if (Object.values(this.apartados).some(a => norm(a.nombre) === norm(nombre))) throw new Aviso(`Ya existe el apartado “${nombre}”.`);
    const orden = Math.max(0, ...Object.values(this.apartados).map(a => a.orden || 0)) + 1, id = nid();
    await this.fs.guardar('apartados', id, { nombre, color: COLORES[Object.keys(this.apartados).length % COLORES.length], orden });
    return `Apartado “${nombre}” creado [${id}]`;
  }

  async nuevoProyecto({ nombre, en }) {
    await this.cargar();
    const [a] = this.buscarLugar(en);
    if (!a) throw new Aviso('Un proyecto tiene que estar dentro de un apartado.');
    const id = nid();
    await this.fs.guardar('proyectos', id, { nombre, apartado: a });
    return `Proyecto “${nombre}” creado en ${this.apartados[a].nombre} [${id}]`;
  }

  async crearNota(a, p, titulo, bloques, extra = {}) {
    const id = nid();
    await this.fs.guardar('notas', id, { titulo, a, p, fijada: false, bloques, creado: Date.now(), actualizado: Date.now(), ...extra });
    return id;
  }
}

// --- utilidades del modelo (mismas reglas que index.html) ---
// Mismo formato de id que la app: 'x' + 7 caracteres al azar + 4 del reloj, en base 36.
function nid() { const b = new Uint8Array(7); crypto.getRandomValues(b); return 'x' + [...b].map(x => (x % 36).toString(36)).join('') + Date.now().toString(36).slice(-4); }
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const nuevoItem = t => ({ id: nid(), t: String(t || ''), h: false, c: [] });
const conAlgo = it => !!(String(it.t || '').trim() || (it.adj || []).length || it.ref);
const contarP = items => items.reduce((s, it) => it.h ? s : s + (conAlgo(it) ? 1 : 0) + contarP(it.c || []), 0);
const pendNota = n => (n.bloques || []).reduce((s, b) => b.tipo === 'lista' ? s + contarP(b.items || []) : s, 0);
function* recorrer(items, padre = null) { for (const it of items) { yield [it, padre, items]; yield* recorrer(it.c || [], it); } }
function marcar(it, v) { it.h = v; it.hf = v ? (it.hf || Date.now()) : 0; for (const c of it.c || []) marcar(c, v); }
function normalizar(items) {
  for (const it of items) { it.c = it.c || []; if (it.c.length) { normalizar(it.c); it.h = it.c.every(x => x.h); } }
  const a = items.filter(x => !x.h), b = items.filter(x => x.h); items.splice(0, items.length, ...a, ...b);
}
function listaDe(n) {
  let b = (n.bloques || []).find(x => x.tipo === 'lista');
  if (!b) { b = { id: nid(), tipo: 'lista', items: [] }; (n.bloques = n.bloques || []).unshift(b); }
  b.items = b.items || [];
  return b;
}
function itemEn(n, iid) {
  for (const b of n.bloques || []) if (b.tipo === 'lista') for (const [it, padre, arr] of recorrer(b.items || [])) if (it.id === iid) return { b, it, padre, arr };
  throw new Aviso('El ítem ya no está en la nota (¿se borró mientras tanto?).');
}
function lineasItems(items, nivel, hechos, o) {
  for (const it of items) {
    if ((it.h && !hechos) || (!conAlgo(it) && !(it.c || []).length)) continue;
    const extra = [(it.adj || []).length ? `${it.adj.length} dibujo/imagen` : '', it.ref ? `→ nota ${it.ref}` : ''].filter(Boolean);
    o.push(`${'    '.repeat(nivel)}  ${it.h ? '☑' : '☐'} ${it.t || '(sin texto)'} [${it.id}]${extra.length ? ` (${extra.join(', ')})` : ''}`);
    lineasItems(it.c || [], nivel + 1, hechos, o);
  }
}
function elegir(cand, texto, que, describir) {
  if (cand.length === 1) return cand[0];
  if (!cand.length) throw new Aviso(`No encontré ningún ${que} con “${texto}”.`);
  throw new Aviso(`Hay ${cand.length} que coinciden con “${texto}”; sé más específico o usá el id:\n` + cand.slice(0, 15).map(c => '  - ' + describir(c)).join('\n'));
}

/* ====================== Firestore por REST con la cuenta de servicio ====================== */

class Firestore {
  constructor(env) {
    this.sa = JSON.parse(env.CLAVE_SA);
    this.uid = env.UID;
    this.base = `https://firestore.googleapis.com/v1/projects/${this.sa.project_id}/databases/(default)/documents`;
    this.raiz = `projects/${this.sa.project_id}/databases/(default)/documents/usuarios/${this.uid}`;
  }

  async token() {
    if (tokenGoogle && tokenGoogle.vence > Date.now() + 60000) return tokenGoogle.valor;
    const ahora = Math.floor(Date.now() / 1000);
    const cab = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const carga = b64url(JSON.stringify({ iss: this.sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600 }));
    const pem = this.sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const clave = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const firma = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', clave, new TextEncoder().encode(cab + '.' + carga));
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cab}.${carga}.${b64url(firma)}` }),
    });
    const d = await r.json();
    if (!d.access_token) throw new Error('Google no dio acceso a Firestore: ' + JSON.stringify(d));
    tokenGoogle = { valor: d.access_token, vence: Date.now() + (d.expires_in || 3600) * 1000 };
    return tokenGoogle.valor;
  }

  async pedir(metodo, ruta, cuerpo) {
    const r = await fetch(ruta.startsWith('http') ? ruta : this.base + ruta, {
      method: metodo,
      headers: { authorization: 'Bearer ' + await this.token(), 'content-type': 'application/json' },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error((d.error && d.error.message) || r.status); e.estado = d.error && d.error.status; throw e; }
    return d;
  }

  async listar(coleccion) {
    const o = {};
    let pagina = '';
    do {
      const d = await this.pedir('GET', `/usuarios/${this.uid}/${coleccion}?pageSize=300${pagina ? '&pageToken=' + encodeURIComponent(pagina) : ''}`);
      for (const doc of d.documents || []) { const id = doc.name.split('/').pop(); o[id] = { ...desdeFs(doc.fields || {}), id }; }
      pagina = d.nextPageToken;
    } while (pagina);
    return o;
  }

  async guardar(coleccion, id, datos) {
    const { id: _, ...resto } = datos;
    await this.pedir('POST', ':commit', { writes: [{ update: { name: `${this.raiz}/${coleccion}/${id}`, fields: aFs(resto) } }] });
  }

  // Leer → cambiar → guardar con la condición de que la nota no haya cambiado (si cambió, se reintenta).
  async modificarNota(id, cambio) {
    for (let intento = 0; intento < 4; intento++) {
      const doc = await this.pedir('GET', `/usuarios/${this.uid}/notas/${id}`);
      const n = desdeFs(doc.fields || {});
      const resultado = cambio(n);
      n.actualizado = Date.now();
      try {
        await this.pedir('POST', ':commit', { writes: [{ update: { name: doc.name, fields: aFs(n) }, currentDocument: { updateTime: doc.updateTime } }] });
        return resultado;
      } catch (e) {
        if (e.estado !== 'FAILED_PRECONDITION' && e.estado !== 'ABORTED') throw e;
      }
    }
    throw new Aviso('La nota está cambiando mucho en este momento; probá de nuevo en un rato.');
  }
}
let tokenGoogle = null;

// Conversión entre objetos comunes y el formato tipado de la API REST de Firestore.
function aFs(o) { return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, valorFs(v)])); }
function valorFs(v) {
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(valorFs) } };
  return { mapValue: { fields: aFs(v) } };
}
function desdeFs(f) { return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, valorDesdeFs(v)])); }
function valorDesdeFs(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(valorDesdeFs);
  if ('mapValue' in v) return desdeFs(v.mapValue.fields || {});
  return null;
}

/* ====================== utilidades ====================== */

function aleatorio(n) { const b = new Uint8Array(n); crypto.getRandomValues(b); return b64url(b); }
function b64url(x) {
  const bytes = typeof x === 'string' ? new TextEncoder().encode(x) : new Uint8Array(x);
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256b64url(s) { return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
// Comparación que tarda lo mismo acierte o no (para no dar pistas de la frase).
async function iguales(a, b) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = b.length ? 0 : 1;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cors = () => ({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate' });
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...cors(), 'content-type': 'application/json' } });
const texto = t => new Response(t, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
function pagina(titulo, cuerpo, status = 200) {
  return new Response(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(titulo)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:10vh auto;padding:0 16px;color:#15181c}h1{font-size:22px}label{display:grid;gap:4px;margin:14px 0}input{height:44px;border:1px solid #dcdfe3;border-radius:10px;padding:0 10px;font-size:16px}.fila{display:flex;gap:8px}button{min-height:44px;padding:8px 16px;border-radius:10px;border:1px solid #dcdfe3;background:#fff;font-size:16px}.pri{background:#f26a1b;border-color:#f26a1b;color:#fff;font-weight:600}.mal{color:#d9361e}</style>
</head><body><h1>${esc(titulo)}</h1>${cuerpo}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' } });
}
