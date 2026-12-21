# Notas y pendientes

App personal para reemplazar Google Keep: listas de pendientes anidadas por apartado y proyecto, una vista que junta todos los pendientes, notas con texto, dibujos a mano e imágenes anotadas. Anda en el celular y en la compu desde el navegador, se instala con ícono propio y funciona sin señal.

## Archivos

| Archivo | Qué es |
|---|---|
| `index.html` | Toda la app: pantalla, estilos y lógica. |
| `datos.js` | Conexión con Firebase: inicio de sesión con Google y base Firestore. |
| `firebase-config.js` | Datos del proyecto de Firebase (no son secretos). |
| `reglas-firestore.txt` | Reglas de seguridad: cada usuario ve solo lo suyo. Se pegan en la consola de Firebase. |
| `manifest.webmanifest`, `iconos/` | Permiten instalarla como app desde Chrome. |
| `sw.js` | Guarda la app en el teléfono para que abra sin señal. Al publicar cambios, subir `VERSION`. |

## Datos (Firestore, bajo `usuarios/<uid>/`)

- `apartados` {nombre, color, orden} · `proyectos` {nombre, apartado}
- `notas` {titulo, a, p, fijada, principal, lista, bloques[], creado, actualizado}
  - `lista: true` = nota creada como lista de pendientes: aparece en la vista Pendientes del apartado aunque esté vacía.
    La vista Pendientes de un apartado o proyecto junta todas sus listas.
  - lista: {id, tipo:'lista', items:[{id, t, h, hf, c:[...], pl, adj, ref}]} (h = tildado, hf = fecha en que se tildó)
    - adj: hojas adjuntas al ítem (dibujos o imágenes anotadas), cada una {id, alto, fondo, mini}
    - ref: id de otra nota ("→ Ver nota")
  - texto: {id, tipo:'texto', texto}
  - dibujo: {id, tipo:'dibujo', alto, fondo, mini} (fondo = id de imagen, o vacío para hoja en blanco)
  - mini: miniatura JPEG chica (data URL) del dibujo, para mostrarla sin cargar los trazos.
- `trazos` {bloque, nota, k, d}: trazos de una hoja (bloque = id de la hoja, sea bloque o adjunto), "color grosor:x,y,presión,…" separados por "|"; hoja de 1000 de ancho.
- `imagenes` {nota, d}: foto como JPEG en base64 (máx. ~900 KB por documento).
- `papelera` {tipo:'item'|'nota', fecha, …}: lo borrado, recuperable 30 días.

Sin `firebase-config.js` completo, la app funciona guardando solo en el navegador (sirve para probar).

## Puesta en marcha (una sola vez)

1. Crear el proyecto en https://console.firebase.google.com con la cuenta de Google.
2. Agregar una app web, copiar su `firebaseConfig` en `firebase-config.js`.
3. Authentication → habilitar el proveedor Google; en "Dominios autorizados" agregar el dominio donde se publica la app.
4. Firestore Database → crear base (modo producción) → pestaña Reglas → pegar `reglas-firestore.txt` → Publicar.
5. Publicar los archivos en un hosting con https (ver la sección "Publicación").

## Claude: leer y escribir las notas

- **Claude Code** (en la compu): `claude/np.py` es una herramienta de línea de comandos con las mismas
  operaciones de la app (ver `claude/SKILL.md`). Necesita `pip install firebase-admin` y la clave de la
  cuenta de servicio de Firebase en `~/.notas-pendientes/clave.json` (Consola de Firebase →
  Configuración del proyecto → Cuentas de servicio → Generar nueva clave privada). **Esa clave no va al
  repo ni al Drive.** Para que todas las sesiones la usen, copiar `claude/SKILL.md` a
  `~/.claude/skills/notas-pendientes/SKILL.md`.
- **Chat de Claude (claude.ai y celular)**: el conector MCP de `conector/` (ver `conector/LEEME.md`).

