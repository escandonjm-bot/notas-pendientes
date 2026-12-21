"""Prueba de np.py sin conexión: reemplaza Firestore por una base en memoria y recorre los comandos.
Correr: python -I claude/prueba_np.py  (tiene que terminar con "TODO OK")."""
import contextlib
import copy
import io
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, str(Path(__file__).parent))
import np as herramienta  # noqa: E402

BASE = {}  # (coleccion, id) -> datos


class Doc:
    def __init__(self, c, i):
        self.c, self.id = c, i

    def set(self, datos):
        BASE[(self.c, self.id)] = copy.deepcopy(datos)


class Col:
    def __init__(self, c):
        self.c = c

    def document(self, i):
        return Doc(self.c, i)

    def stream(self):
        for (c, i), d in list(BASE.items()):
            if c == self.c:
                yield type("Snap", (), {"id": i, "to_dict": lambda self, d=d: copy.deepcopy(d)})()


def modificar_nota(nota_id, cambio):
    n = copy.deepcopy(BASE[("notas", nota_id)])
    r = cambio(n)
    n["actualizado"] = herramienta.ahora()
    BASE[("notas", nota_id)] = n
    return r


herramienta.col = Col
herramienta.modificar_nota = modificar_nota

fallas = 0


def correr(*args):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        codigo = herramienta.main(list(args))
    texto = (out.getvalue() + err.getvalue()).strip()
    print(f"  np.py {' '.join(args)}\n    " + texto.replace("\n", "\n    "))
    return codigo, texto


def verificar(cond, que):
    global fallas
    fallas += 0 if cond else 1
    print(("✔ " if cond else "✘ ") + que)


c, t = correr("nuevo-apartado", "AESA"); verificar(c == 0, "nuevo-apartado")
c, t = correr("nuevo-proyecto", "LANor 2", "--en", "aesa"); verificar(c == 0, "nuevo-proyecto")
c, t = correr("nueva-lista", "Presentación fundaciones", "--en", "AESA", "--items", "Armar láminas", "Pedir datos de suelo"); verificar(c == 0, "nueva-lista")
c, t = correr("agregar", "Revisar cómputo", "--lista", "presentacion"); verificar("Presentación fundaciones" in t, "agregar a lista por parte del título")
c, t = correr("agregar", "Llamar a Obarrio", "--en", "AESA"); verificar("Pendientes de AESA" in t, "agregar sin lista crea la principal")
c, t = correr("agregar", "Otro", "--en", "AESA"); verificar(sum(1 for k in BASE if k[0] == "notas") == 2, "reutiliza la principal")
c, t = correr("agregar", "Bases", "Vigas", "--en", "AESA", "--bajo", "Revisar cómputo"); verificar(c == 0, "subítems con --bajo")
c, t = correr("tildar", "datos de suelo"); verificar("Tildado" in t, "tildar")
c, t = correr("pendientes", "--en", "AESA"); verificar("datos de suelo" not in t and "Bases" in t, "pendientes sin tildados y con subítems")
c, t = correr("pendientes", "--lista", "Presentación", "--hechos"); verificar("☑ Pedir datos de suelo" in t, "--hechos")
c, t = correr("destildar", "datos de suelo"); verificar("Vuelto" in t, "destildar")
c, t = correr("editar", "Armar láminas", "Armar láminas de bases"); verificar(c == 0, "editar")
c, t = correr("tildar", "a"); verificar(c == 1 and "coinciden" in t, "ambigüedad informada")
c, t = correr("nueva-nota", "Criterios LANor", "--en", "AESA/LANor 2", "--texto", "Flecha L/250"); verificar(c == 0, "nueva-nota en Apartado/Proyecto")
c, t = correr("escribir", "Criterios LANor", "Segundo párrafo"); verificar(c == 0, "escribir")
c, t = correr("enlazar", "Obarrio", "Criterios"); verificar(c == 0, "enlazar")
c, t = correr("ver", "Criterios LANor"); verificar("Segundo párrafo" in t, "ver")
c, t = correr("buscar", "obarrio"); verificar("Pendientes de AESA" in t, "buscar")
c, t = correr("borrar", "Otro"); verificar(any(k[0] == "papelera" for k in BASE), "borrar a la papelera")
c, t = correr("mover", "Criterios LANor", "--en", "Generales"); verificar(c == 0, "mover")
c, t = correr("estructura"); verificar("LANor 2 (proyecto)" in t, "estructura")
c, t = correr("pendientes", "--en", "Inexistente"); verificar(c == 1, "lugar inexistente")
pres = next(d for (col, _), d in BASE.items() if col == "notas" and d["titulo"] == "Presentación fundaciones")
rev = next(i for i in pres["bloques"][0]["items"] if i["t"] == "Revisar cómputo")
verificar(pres.get("lista") is True and len(rev["c"]) == 2, "formato: lista:true y subítems bajo su padre")
verificar(all(len(i["id"]) == 12 and i["id"].startswith("x") for i in pres["bloques"][0]["items"]), "ids con el formato de la app")
print("\n" + (f"{fallas} FALLA(S)" if fallas else "TODO OK"))
sys.exit(1 if fallas else 0)
