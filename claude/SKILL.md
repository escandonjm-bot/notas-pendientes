---
name: notas-pendientes
description: Leer y modificar la app "Notas y pendientes" de Juan (listas de pendientes por apartado y proyecto, notas). Usar SIEMPRE que Juan pida anotar, agregar, tildar, borrar o consultar un pendiente, una lista o una nota ("anotame…", "agregá a pendientes…", "¿qué tengo pendiente en AESA?", "tachá…", "haceme una nota con…"), aunque no nombre la app.
---

# Notas y pendientes

La app de Juan (https://escandonjm-bot.github.io/notas-pendientes/) guarda todo en Firebase.
Desde Claude Code se lee y se escribe con la herramienta `np.py` del repo `notas-pendientes`:

```
python -I "C:/Proyectos/notas-pendientes/claude/np.py" <comando> …
```

(Si el repo está en otra carpeta en esta compu, usar esa ruta.)

## Cómo está organizado
- **Apartados** (por ejemplo AESA), con **proyectos** adentro. "Generales" = sin apartado.
- **Listas**: notas con una lista de pendientes. La vista Pendientes de un apartado junta todas sus listas.
- Cada apartado o proyecto tiene una **lista principal** ("Pendientes de AESA"): es donde va un pendiente si no se dice la lista.
- Lo tildado va a "Hechos" con la fecha; lo borrado va a la papelera de la app (30 días).

## Comandos
| Para | Comando |
|---|---|
| Ver apartados, proyectos y listas | `estructura` |
| Pendientes de un lugar o lista | `pendientes [--en AESA] [--lista "Presentación"] [--hechos]` |
| Agregar | `agregar "texto" ["otro"…] [--lista L] [--en LUGAR] [--bajo ITEM]` |
| Tildar / destildar | `tildar ITEM [--lista L]` · `destildar ITEM` |
| Cambiar texto | `editar ITEM "nuevo texto"` |
| Borrar (a la papelera) | `borrar ITEM` |
| Lista nueva | `nueva-lista "Título" [--en LUGAR] [--items a b c]` |
| Nota nueva | `nueva-nota "Título" [--en LUGAR] [--texto "…"] [--items …]` |
| Agregar párrafo a una nota | `escribir NOTA "texto"` |
| Ver una nota completa | `ver NOTA` |
| Buscar | `buscar "texto"` |
| Enlazar un pendiente a una nota | `enlazar ITEM NOTA` |
| Mover una nota | `mover NOTA --en LUGAR` |
| Apartado / proyecto nuevo | `nuevo-apartado "Nombre"` · `nuevo-proyecto "Nombre" --en APARTADO` |

- LUGAR: nombre de apartado o proyecto (sin importar mayúsculas ni acentos); `Apartado/Proyecto` si hay dudas; `Generales` = sin apartado.
- ITEM, NOTA, L: texto o parte del texto, o el id que aparece entre corchetes. Si hay varios que coinciden, el comando los lista: elegir por id.

## Criterio
- Antes de agregar en un lugar que no conocés, correr `estructura` para usar los nombres reales.
- No crear apartados, proyectos ni listas nuevas por tu cuenta: si lo que pide Juan no encaja en lo que existe, preguntá.
- Después de escribir, decile a Juan en una línea qué quedó y dónde (lista y apartado).
- Si el comando dice que falta la clave, la clave de Firebase va en `~/.notas-pendientes/clave.json` (ver `LEEME.md` del repo).
