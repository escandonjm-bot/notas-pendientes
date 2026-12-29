# Conector para el chat de Claude

`worker.js` es un servidor MCP que deja que Claude (claude.ai, la app del celular y Claude Code) lea y
modifique las notas y pendientes. Corre gratis en Cloudflare Workers y se instala desde la página web
de Cloudflare, sin instalar nada en la compu.

Seguridad: al conectarlo, Claude abre una página que pide la **frase secreta**. Sin la frase nadie
obtiene acceso (son 8 intentos cada 15 minutos). La clave de Firebase queda guardada como secreto en
Cloudflare, no en el repo.

`prueba.html` lo prueba de punta a punta en el navegador con Firestore simulado
(servir la carpeta del repo y abrir `/conector/prueba.html`: tiene que decir "TODO OK").

## Estado
Ya instalado en la cuenta de Cloudflare de Juan: worker `notas-pendientes`, KV `np-kv` enlazado como
`NP_KV` y variable `UID` cargada. Dirección del conector:
**https://notas-pendientes.escandon-jm.workers.dev/mcp**
Secretos `CLAVE_SA` y `FRASE` cargados por Juan, y conector agregado en Claude y en uso desde el 29/12/2026.

## Instalación (una sola vez, unos 15 minutos)

1. Crear una cuenta gratis en https://dash.cloudflare.com/sign-up (con el correo de siempre).
2. **Almacenamiento KV**: en el menú, *Storage & Databases → KV* (o *Workers KV*) → **Create** →
   nombre `np-kv`.
3. **Worker**: *Compute (Workers) → Workers & Pages → Create → Create Worker* → nombre
   `notas-pendientes` → **Deploy** (crea uno de ejemplo).
4. **Edit code**: borrar todo lo que hay, pegar el contenido entero de `worker.js` → **Deploy**.
5. En el worker, *Settings → Bindings → Add → KV namespace*: variable `NP_KV`, namespace `np-kv`.
6. En *Settings → Variables and Secrets → Add*, tildando **Secret**, estas tres (UID puede ir sin tildar):
   - `CLAVE_SA`: el contenido entero del archivo `.json` de la cuenta de servicio de Firebase.
   - `UID`: el id de usuario de Juan en la app (lo da `python claude/np.py configurar`, queda en
     `~/.notas-pendientes/config.json`).
   - `FRASE`: una frase secreta larga, que solo sepa Juan (guardarla en el administrador de contraseñas).
7. La dirección del conector es `https://notas-pendientes.<tu-subdominio>.workers.dev/mcp`
   (Cloudflare la muestra arriba en la página del worker; agregar `/mcp` al final).

## Conectarlo a Claude

- **claude.ai** (sirve también para la app del celular): *Configuración → Conectores → Agregar conector
  personalizado* → nombre "Notas y pendientes", URL la de arriba → **Conectar** → se abre la página de la
  frase → **Permitir**.
- **Claude Code**: los conectores de claude.ai aparecen solos en Claude Code cuando se entra con la misma
  cuenta. Si no, en una terminal: `claude mcp add --transport http notas-pendientes <URL>`.

## Para actualizarlo
Pegar la versión nueva de `worker.js` en *Edit code* → **Deploy**. Los secretos y el KV quedan.
