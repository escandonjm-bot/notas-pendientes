"""Herramienta de línea de comandos para que Claude (o cualquiera) lea y escriba en la app
"Notas y pendientes" directamente en Firestore.

Usa la clave de cuenta de servicio de Firebase (que se baja de la consola, en Configuración del
proyecto → Cuentas de servicio). Esa clave NO va en el repo: se busca en NP_CLAVE o en
~/.notas-pendientes/clave.json. La cuenta de servicio saltea las reglas de Firestore, así que el
programa escribe siempre bajo usuarios/<uid>/ del dueño (guardado en ~/.notas-pendientes/config.json).

Respeta el mismo formato de datos que la app (ver LEEME.md): notas con bloques, ítems anidados,
"Hechos" con fecha, papelera, etc. Cada cambio a una nota se hace en una transacción, para no pisar
lo que se esté editando al mismo tiempo desde el teléfono.

Ejemplos:
  python np.py estructura
  python np.py pendientes --en AESA
  python np.py agregar "Pedir datos de suelo" --lista "Presentación fundaciones"
  python np.py tildar "datos de suelo"
  python np.py nueva-lista "Compras obra" --en "Córdoba 3113" --items "Hierro 12" "Alambre"
  python np.py ayuda
"""
import argparse
import json
import os
import random
import string
import sys
import time
import unicodedata
from pathlib import Path

CARPETA = Path(os.environ.get("NP_CARPETA", Path.home() / ".notas-pendientes"))
CLAVE = Path(os.environ.get("NP_CLAVE", CARPETA / "clave.json"))
CONFIG = CARPETA / "config.json"
COLORES = ['#2563eb', '#e11d48', '#16a34a', '#f59e0b', '#7c3aed', '#0891b2', '#db2777', '#78716c']


class Error(Exception):
    """Error para mostrarle al usuario (sin traza)."""


# ---------- conexión ----------
_db = None
_uid = None


def conectar():
    global _db, _uid
    if _db:
        return _db
    if not CLAVE.exists():
        raise Error(f"No encuentro la clave de Firebase en {CLAVE}. Bajala de la consola de Firebase "
                    "(Configuración del proyecto → Cuentas de servicio → Generar nueva clave privada) "
                    "y guardala ahí, o indicá la ruta en la variable NP_CLAVE.")
    import firebase_admin
    from firebase_admin import credentials, firestore
    if not firebase_admin._apps:
        firebase_admin.initialize_app(credentials.Certificate(str(CLAVE)))
    _db = firestore.client()
    _uid = leer_uid()
    return _db


def leer_uid():
    if CONFIG.exists():
        uid = json.loads(CONFIG.read_text(encoding="utf-8")).get("uid")
        if uid:
            return uid
    # Sin configurar: si hay un solo usuario en la app, es el dueño.
    from firebase_admin import auth
    usuarios = list(auth.list_users().iterate_all())
    if len(usuarios) == 1:
        guardar_config({"uid": usuarios[0].uid, "email": usuarios[0].email})
        return usuarios[0].uid
    raise Error("No sé de qué usuario son las notas. Corré: np.py configurar --email TU_CORREO")


def guardar_config(datos):
    CARPETA.mkdir(parents=True, exist_ok=True)
    CONFIG.write_text(json.dumps(datos, ensure_ascii=False, indent=2), encoding="utf-8")


def col(nombre):
    return conectar().collection("usuarios").document(_uid).collection(nombre)


def leer(nombre):
    return {d.id: {**d.to_dict(), "id": d.id} for d in col(nombre).stream()}


def sin_id(o):
    return {k: v for k, v in o.items() if k != "id"}


# ---------- utilidades del modelo (mismas reglas que index.html) ----------
def nid():
    base = string.ascii_lowercase + string.digits
    t = int(time.time() * 1000)
    b36 = ""
    while t:
        t, r = divmod(t, 36)
        b36 = base[r] + b36
    return "x" + "".join(random.choice(base) for _ in range(7)) + b36[-4:]


def ahora():
    return int(time.time() * 1000)


def norm(s):
    s = unicodedata.normalize("NFD", str(s or "").lower())
    return "".join(c for c in s if unicodedata.category(c) != "Mn").strip()


def nuevo_item(t=""):
    return {"id": nid(), "t": t, "h": False, "c": []}


def marcar(it, valor):
    it["h"] = valor
    it["hf"] = (it.get("hf") or ahora()) if valor else 0
    for c in it.get("c") or []:
        marcar(c, valor)


def normalizar(items):
    """Un ítem con subítems queda tildado si lo están todos; los tildados van al final."""
    for it in items:
        it.setdefault("c", [])
        if it["c"]:
            normalizar(it["c"])
            it["h"] = all(x.get("h") for x in it["c"])
    items[:] = [x for x in items if not x.get("h")] + [x for x in items if x.get("h")]


def con_algo(it):
    return bool(str(it.get("t", "")).strip() or it.get("adj") or it.get("ref"))


def contar_pend(items):
    return sum((0 if it.get("h") else (1 if con_algo(it) else 0) + contar_pend(it.get("c") or []))
               for it in items)


def pend_nota(n):
    return sum(contar_pend(b.get("items") or []) for b in n.get("bloques") or [] if b.get("tipo") == "lista")


def recorrer(items, nivel=0, padre=None):
    for it in items:
        yield it, nivel, padre, items
        yield from recorrer(it.get("c") or [], nivel + 1, it)


# ---------- lugares: apartados, proyectos, Generales ----------
class Datos:
    def __init__(self):
        self.apartados = leer("apartados")
        self.proyectos = leer("proyectos")
        self.notas = leer("notas")

    def lugar(self, n):
        p = n.get("p")
        if p and p in self.proyectos:
            a = self.proyectos[p].get("apartado")
            return (a if a in self.apartados else ""), p
        a = n.get("a")
        return (a if a and a in self.apartados else ""), ""

    def nombre_lugar(self, n):
        a, p = self.lugar(n)
        partes = [self.apartados[a]["nombre"] if a else "Generales"]
        if p:
            partes.append(self.proyectos[p]["nombre"])
        return " › ".join(partes)

    def buscar_lugar(self, texto):
        """Devuelve (apartado, proyecto) a partir de un nombre. "Generales" o vacío = sin apartado.
        Acepta "Apartado/Proyecto" para desambiguar."""
        if not texto or norm(texto) in ("generales", "general", "todo"):
            return "", ""
        if "/" in texto:
            ap, pr = texto.split("/", 1)
            a, _ = self.buscar_lugar(ap)
            cand = [p for p in self.proyectos.values() if p.get("apartado") == a and norm(pr) in norm(p["nombre"])]
            return a, elegir(cand, pr, "proyecto", lambda p: p["nombre"])["id"]
        q = norm(texto)
        aps = [a for a in self.apartados.values() if norm(a["nombre"]) == q] or \
              [a for a in self.apartados.values() if q in norm(a["nombre"])]
        prs = [p for p in self.proyectos.values() if norm(p["nombre"]) == q] or \
              [p for p in self.proyectos.values() if q in norm(p["nombre"])]
        if aps and not prs:
            return elegir(aps, texto, "apartado", lambda a: a["nombre"])["id"], ""
        if prs and not aps:
            p = elegir(prs, texto, "proyecto", lambda p: p["nombre"])
            return p.get("apartado", ""), p["id"]
        if aps and prs:
            exactos = [a for a in aps if norm(a["nombre"]) == q]
            if len(exactos) == 1:
                return exactos[0]["id"], ""
            raise Error(f"“{texto}” coincide con apartados y proyectos; usá “Apartado/Proyecto”.")
        raise Error(f"No hay ningún apartado ni proyecto que se llame “{texto}”. Mirá: np.py estructura")

    def en_alcance(self, n, a, p, solo_propias=False):
        la, lp = self.lugar(n)
        if p:
            return lp == p
        if a:
            return la == a and (not lp if solo_propias else True)
        return (not la and not lp) if solo_propias else True

    def listas(self):
        """Notas que funcionan como listas: tienen un bloque de lista."""
        return [n for n in self.notas.values() if any(b.get("tipo") == "lista" for b in n.get("bloques") or [])]

    def buscar_nota(self, texto, a=None, p=None, solo_listas=False):
        if texto in self.notas:
            return self.notas[texto]
        cand = self.listas() if solo_listas else list(self.notas.values())
        if a is not None:
            cand = [n for n in cand if self.en_alcance(n, a, p)]
        q = norm(texto)
        exactos = [n for n in cand if norm(n.get("titulo")) == q]
        cand = exactos or [n for n in cand if q in norm(n.get("titulo"))]
        que = "lista" if solo_listas else "nota"
        return elegir(cand, texto, que, lambda n: f"{n.get('titulo') or 'Sin título'} ({self.nombre_lugar(n)})")

    def buscar_item(self, texto, notas=None, incluir_hechos=True):
        """Busca un ítem por id o por texto (sin importar mayúsculas ni acentos)."""
        notas = notas if notas is not None else list(self.notas.values())
        cand = []
        for n in notas:
            for b in n.get("bloques") or []:
                if b.get("tipo") != "lista":
                    continue
                for it, _, padre, arr in recorrer(b.get("items") or []):
                    if it.get("id") == texto:
                        return n, b, it
                    if (incluir_hechos or not it.get("h")) and norm(texto) in norm(it.get("t")):
                        cand.append((n, b, it))
        exactos = [c for c in cand if norm(c[2].get("t")) == norm(texto)]
        if len(exactos) == 1:
            return exactos[0]
        return elegir(cand, texto, "pendiente",
                      lambda c: f"{c[2].get('t')} [{c[2]['id']}] en “{c[0].get('titulo') or 'Sin título'}”"
                                f"{' (hecho)' if c[2].get('h') else ''}")


def elegir(cand, texto, que, describir):
    if len(cand) == 1:
        return cand[0]
    if not cand:
        raise Error(f"No encontré ningún {que} con “{texto}”.")
    opciones = "\n".join("  - " + describir(c) for c in cand[:15])
    raise Error(f"Hay {len(cand)} que coinciden con “{texto}”; sé más específico o usá el id:\n{opciones}")


# ---------- escritura de una nota en transacción ----------
def modificar_nota(nota_id, cambio):
    """Lee la nota dentro de una transacción, le aplica cambio(nota) y la guarda."""
    from firebase_admin import firestore
    db = conectar()
    ref = col("notas").document(nota_id)

    @firestore.transactional
    def hacer(tr):
        snap = ref.get(transaction=tr)
        if not snap.exists:
            raise Error("La nota ya no existe (¿se borró mientras tanto?).")
        n = snap.to_dict()
        resultado = cambio(n)
        n["actualizado"] = ahora()
        tr.set(ref, n)
        return resultado

    return hacer(db.transaction())


def crear_nota(a, p, titulo, bloques, **extra):
    n = {"titulo": titulo, "a": a, "p": p, "fijada": False, "bloques": bloques,
         "creado": ahora(), "actualizado": ahora(), **extra}
    i = nid()
    col("notas").document(i).set(n)
    return i


def lista_de(n):
    b = next((b for b in n.get("bloques") or [] if b.get("tipo") == "lista"), None)
    if not b:
        b = {"id": nid(), "tipo": "lista", "items": []}
        n.setdefault("bloques", []).insert(0, b)
    return b


def item_en(n, item_id):
    for b in n.get("bloques") or []:
        if b.get("tipo") == "lista":
            for it, _, padre, arr in recorrer(b.get("items") or []):
                if it["id"] == item_id:
                    return b, it, padre, arr
    raise Error("El ítem ya no está en la nota (¿se borró mientras tanto?).")


# ---------- comandos ----------
def c_configurar(args):
    conectar_sin_uid()
    from firebase_admin import auth
    if args.email:
        u = auth.get_user_by_email(args.email)
    else:
        usuarios = list(auth.list_users().iterate_all())
        if len(usuarios) != 1:
            raise Error("Hay varios usuarios: indicá --email.")
        u = usuarios[0]
    guardar_config({"uid": u.uid, "email": u.email})
    print(f"Listo: las notas son de {u.email}.")


def conectar_sin_uid():
    import firebase_admin
    from firebase_admin import credentials
    if not CLAVE.exists():
        raise Error(f"No encuentro la clave de Firebase en {CLAVE}.")
    if not firebase_admin._apps:
        firebase_admin.initialize_app(credentials.Certificate(str(CLAVE)))


def c_estructura(args):
    d = Datos()
    def listas_en(a, p, propias=True):
        ns = [n for n in d.listas() if d.en_alcance(n, a, p, solo_propias=propias)]
        ns.sort(key=lambda n: (not n.get("principal"), -(n.get("actualizado") or 0)))
        return ns
    def linea(n, sangria):
        k = pend_nota(n)
        print(f"{sangria}· {n.get('titulo') or 'Sin título'} [{n['id']}]" + (f" — {k} pendiente{'s' if k != 1 else ''}" if k else ""))
    print("Generales")
    for n in listas_en("", ""):
        linea(n, "    ")
    for a in sorted(d.apartados.values(), key=lambda a: (a.get("orden") or 0, a["nombre"])):
        print(f"{a['nombre']} [{a['id']}]")
        for n in listas_en(a["id"], ""):
            linea(n, "    ")
        for p in sorted((p for p in d.proyectos.values() if p.get("apartado") == a["id"]), key=lambda p: p["nombre"]):
            print(f"  {p['nombre']} (proyecto) [{p['id']}]")
            for n in listas_en(a["id"], p["id"]):
                linea(n, "      ")
    otras = [n for n in d.notas.values() if n not in d.listas()]
    if otras:
        print(f"\n(+ {len(otras)} nota{'s' if len(otras) != 1 else ''} sin lista; usá np.py buscar o np.py notas)")


def imprimir_items(items, nivel, hechos=False):
    for it in items:
        if it.get("h") and not hechos:
            continue
        if not con_algo(it) and not it.get("c"):
            continue
        extra = []
        if it.get("adj"):
            extra.append(f"{len(it['adj'])} dibujo/imagen")
        if it.get("ref"):
            extra.append(f"→ nota {it['ref']}")
        marca = "☑" if it.get("h") else "☐"
        print("    " * nivel + f"  {marca} {it.get('t') or '(sin texto)'} [{it['id']}]" + (f" ({', '.join(extra)})" if extra else ""))
        imprimir_items(it.get("c") or [], nivel + 1, hechos)


def c_pendientes(args):
    d = Datos()
    a, p = d.buscar_lugar(args.en) if args.en else ("", "")
    if args.lista:
        notas = [d.buscar_nota(args.lista, a if args.en else None, p, solo_listas=True)]
    else:
        notas = [n for n in d.listas() if d.en_alcance(n, a, p) and (pend_nota(n) or args.hechos)]
    notas.sort(key=lambda n: (d.nombre_lugar(n), not n.get("principal"), -(n.get("actualizado") or 0)))
    if not notas:
        print("No hay pendientes.")
        return
    for n in notas:
        print(f"\n{d.nombre_lugar(n)} › {n.get('titulo') or 'Sin título'} [{n['id']}]")
        for b in n.get("bloques") or []:
            if b.get("tipo") == "lista":
                imprimir_items(b.get("items") or [], 0, args.hechos)


def c_ver(args):
    d = Datos()
    n = d.buscar_nota(args.nota)
    print(f"{n.get('titulo') or 'Sin título'} [{n['id']}] — {d.nombre_lugar(n)}")
    for b in n.get("bloques") or []:
        t = b.get("tipo")
        if t == "texto":
            print("\n" + (b.get("texto") or ""))
        elif t == "dibujo":
            print("\n[" + ("imagen con anotaciones" if b.get("fondo") else "dibujo a mano") + "]")
        else:
            print()
            imprimir_items(b.get("items") or [], 0, hechos=True)


def c_buscar(args):
    d = Datos()
    q = norm(args.texto)
    def texto(n):
        partes = [n.get("titulo") or ""]
        for b in n.get("bloques") or []:
            if b.get("tipo") == "texto":
                partes.append(b.get("texto") or "")
            elif b.get("tipo") == "lista":
                partes += [it.get("t", "") for it, *_ in recorrer(b.get("items") or [])]
        return norm("\n".join(partes))
    hall = [n for n in d.notas.values() if q in texto(n)]
    for n in sorted(hall, key=lambda n: -(n.get("actualizado") or 0)):
        print(f"· {n.get('titulo') or 'Sin título'} [{n['id']}] — {d.nombre_lugar(n)}")
    if not hall:
        print("Nada encontrado.")


def destino_lista(d, args):
    """La lista donde agregar: la indicada con --lista, o la principal del lugar (como el campo
    rápido de la app: "Pendientes de <apartado>"), que se crea si no existe."""
    a, p = d.buscar_lugar(args.en) if args.en else ("", "")
    if args.lista:
        return d.buscar_nota(args.lista, a if args.en else None, p, solo_listas=True)["id"]
    principal = [n for n in d.notas.values() if n.get("principal") and d.en_alcance(n, a, p, solo_propias=True)]
    if principal:
        return principal[0]["id"]
    nombre = d.proyectos[p]["nombre"] if p else d.apartados[a]["nombre"] if a else ""
    titulo = f"Pendientes de {nombre}" if nombre else "Pendientes generales"
    return crear_nota(a, p, titulo, [{"id": nid(), "tipo": "lista", "items": []}], principal=True)


def c_agregar(args):
    d = Datos()
    bajo = None
    if args.bajo and not args.lista:
        # Con --bajo y sin --lista, el subítem va a la lista donde está el ítem padre.
        a, p = d.buscar_lugar(args.en) if args.en else ("", "")
        notas = [n for n in d.notas.values() if d.en_alcance(n, a, p)] if args.en else None
        n, _, padre = d.buscar_item(args.bajo, notas)
        nota_id, bajo = n["id"], padre["id"]
    else:
        nota_id = destino_lista(d, args)
        if args.bajo:
            bajo = d.buscar_item(args.bajo, [d.notas[nota_id]])[2]["id"]

    def cambio(n):
        b = lista_de(n)
        if bajo:
            _, padre, _, _ = item_en(n, bajo)
            destino = padre.setdefault("c", [])
        else:
            destino = b["items"]
        nuevos = [nuevo_item(t) for t in args.texto]
        # Una lista recién creada tiene un ítem vacío: se reutiliza.
        vacio = next((x for x in destino if not x.get("h") and not con_algo(x) and not x.get("c")), None)
        if vacio and nuevos:
            vacio["t"] = nuevos.pop(0)["t"]
        destino.extend(nuevos)
        normalizar(b["items"])
        return n.get("titulo")

    titulo = modificar_nota(nota_id, cambio)
    print(f"Agregado{'s' if len(args.texto) > 1 else ''} a “{titulo}”: " + "; ".join(args.texto))


def c_tildar(args, valor=True):
    d = Datos()
    notas = [d.buscar_nota(args.lista, solo_listas=True)] if args.lista else None
    n, _, it = d.buscar_item(args.item, notas, incluir_hechos=not valor)

    def cambio(nota):
        b, x, _, _ = item_en(nota, it["id"])
        marcar(x, valor)
        normalizar(b["items"])
        return x["t"]

    t = modificar_nota(n["id"], cambio)
    print(("Tildado" if valor else "Vuelto a pendiente") + f": {t} (en “{n.get('titulo')}”)")


def c_editar(args):
    d = Datos()
    n, _, it = d.buscar_item(args.item)

    def cambio(nota):
        _, x, _, _ = item_en(nota, it["id"])
        x["t"] = " ".join(args.texto.split("\n"))
    modificar_nota(n["id"], cambio)
    print(f"Cambiado: “{it['t']}” → “{args.texto}”")


def c_borrar(args):
    """Manda el ítem a la papelera de la app (recuperable 30 días)."""
    d = Datos()
    n, _, it = d.buscar_item(args.item)
    info = {}

    def cambio(nota):
        b, x, padre, arr = item_en(nota, it["id"])
        arr.remove(x)
        if not b["items"]:
            b["items"].append(nuevo_item())
        normalizar(b["items"])
        info.update(bloque=b["id"], padre=padre["id"] if padre else "", item=x, titulo=nota.get("titulo") or "")
    modificar_nota(n["id"], cambio)
    col("papelera").document(nid()).set({"tipo": "item", "fecha": ahora(), "nota": n["id"], **info})
    print(f"A la papelera: {it['t']} (se puede recuperar desde la app durante 30 días)")


def c_nueva_lista(args):
    d = Datos()
    a, p = d.buscar_lugar(args.en) if args.en else ("", "")
    items = [nuevo_item(t) for t in args.items] or [nuevo_item()]
    i = crear_nota(a, p, args.titulo, [{"id": nid(), "tipo": "lista", "items": items}], lista=True)
    print(f"Lista “{args.titulo}” creada en {d.nombre_lugar({'a': a, 'p': p})} [{i}]")


def c_nueva_nota(args):
    d = Datos()
    a, p = d.buscar_lugar(args.en) if args.en else ("", "")
    bloques = []
    if args.texto:
        bloques.append({"id": nid(), "tipo": "texto", "texto": args.texto})
    if args.items:
        bloques.append({"id": nid(), "tipo": "lista", "items": [nuevo_item(t) for t in args.items]})
    if not bloques:
        bloques.append({"id": nid(), "tipo": "texto", "texto": ""})
    i = crear_nota(a, p, args.titulo, bloques)
    print(f"Nota “{args.titulo}” creada en {d.nombre_lugar({'a': a, 'p': p})} [{i}]")


def c_escribir(args):
    """Agrega un párrafo (bloque de texto) al final de una nota."""
    d = Datos()
    n = d.buscar_nota(args.nota)

    def cambio(nota):
        nota.setdefault("bloques", []).append({"id": nid(), "tipo": "texto", "texto": args.texto})
    modificar_nota(n["id"], cambio)
    print(f"Texto agregado a “{n.get('titulo')}”.")


def c_enlazar(args):
    d = Datos()
    n, _, it = d.buscar_item(args.item)
    destino = d.buscar_nota(args.nota)

    def cambio(nota):
        _, x, _, _ = item_en(nota, it["id"])
        x["ref"] = destino["id"]
    modificar_nota(n["id"], cambio)
    print(f"“{it['t']}” ahora tiene “→ Ver nota: {destino.get('titulo')}”.")


def c_mover(args):
    d = Datos()
    n = d.buscar_nota(args.nota)
    a, p = d.buscar_lugar(args.en)

    def cambio(nota):
        nota["a"], nota["p"] = a, p
    modificar_nota(n["id"], cambio)
    print(f"“{n.get('titulo')}” movida a {d.nombre_lugar({'a': a, 'p': p})}.")


def c_nuevo_apartado(args):
    d = Datos()
    if any(norm(a["nombre"]) == norm(args.nombre) for a in d.apartados.values()):
        raise Error(f"Ya existe el apartado “{args.nombre}”.")
    orden = max([a.get("orden") or 0 for a in d.apartados.values()] + [0]) + 1
    i = nid()
    col("apartados").document(i).set({"nombre": args.nombre, "color": COLORES[len(d.apartados) % len(COLORES)], "orden": orden})
    print(f"Apartado “{args.nombre}” creado [{i}]")


def c_nuevo_proyecto(args):
    d = Datos()
    a, _ = d.buscar_lugar(args.en)
    if not a:
        raise Error("Un proyecto tiene que estar dentro de un apartado (--en APARTADO).")
    i = nid()
    col("proyectos").document(i).set({"nombre": args.nombre, "apartado": a})
    print(f"Proyecto “{args.nombre}” creado en {d.apartados[a]['nombre']} [{i}]")


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(prog="np.py", description="Leer y escribir en la app Notas y pendientes.")
    sub = ap.add_subparsers(dest="cmd")
    s = sub.add_parser("configurar", help="Indicar de qué cuenta son las notas")
    s.add_argument("--email")
    s.set_defaults(f=c_configurar)
    sub.add_parser("estructura", help="Apartados, proyectos y listas con sus pendientes").set_defaults(f=c_estructura)
    s = sub.add_parser("pendientes", help="Pendientes (todos, de un lugar o de una lista)")
    s.add_argument("--en", help="Apartado o proyecto (o Apartado/Proyecto)")
    s.add_argument("--lista")
    s.add_argument("--hechos", action="store_true", help="Incluir los tildados")
    s.set_defaults(f=c_pendientes)
    s = sub.add_parser("ver", help="Contenido completo de una nota")
    s.add_argument("nota")
    s.set_defaults(f=c_ver)
    s = sub.add_parser("buscar", help="Buscar notas por texto")
    s.add_argument("texto")
    s.set_defaults(f=c_buscar)
    s = sub.add_parser("agregar", help="Agregar uno o más pendientes")
    s.add_argument("texto", nargs="+")
    s.add_argument("--lista", help="Lista destino (título o id)")
    s.add_argument("--en", help="Apartado o proyecto; sin --lista va a su lista principal")
    s.add_argument("--bajo", help="Ítem padre (para subítems)")
    s.set_defaults(f=c_agregar)
    for nombre, valor in (("tildar", True), ("destildar", False)):
        s = sub.add_parser(nombre, help=("Tildar" if valor else "Volver a pendiente") + " un ítem")
        s.add_argument("item", help="Texto (o parte) o id del ítem")
        s.add_argument("--lista")
        s.set_defaults(f=lambda a, v=valor: c_tildar(a, v))
    s = sub.add_parser("editar", help="Cambiar el texto de un ítem")
    s.add_argument("item")
    s.add_argument("texto")
    s.set_defaults(f=c_editar)
    s = sub.add_parser("borrar", help="Mandar un ítem a la papelera")
    s.add_argument("item")
    s.set_defaults(f=c_borrar)
    s = sub.add_parser("nueva-lista", help="Crear una lista de pendientes")
    s.add_argument("titulo")
    s.add_argument("--en")
    s.add_argument("--items", nargs="*", default=[])
    s.set_defaults(f=c_nueva_lista)
    s = sub.add_parser("nueva-nota", help="Crear una nota")
    s.add_argument("titulo")
    s.add_argument("--en")
    s.add_argument("--texto")
    s.add_argument("--items", nargs="*", default=[])
    s.set_defaults(f=c_nueva_nota)
    s = sub.add_parser("escribir", help="Agregar un párrafo a una nota")
    s.add_argument("nota")
    s.add_argument("texto")
    s.set_defaults(f=c_escribir)
    s = sub.add_parser("enlazar", help="Poner en un ítem un enlace a una nota")
    s.add_argument("item")
    s.add_argument("nota")
    s.set_defaults(f=c_enlazar)
    s = sub.add_parser("mover", help="Mover una nota a otro apartado o proyecto")
    s.add_argument("nota")
    s.add_argument("--en", required=True)
    s.set_defaults(f=c_mover)
    s = sub.add_parser("nuevo-apartado")
    s.add_argument("nombre")
    s.set_defaults(f=c_nuevo_apartado)
    s = sub.add_parser("nuevo-proyecto")
    s.add_argument("nombre")
    s.add_argument("--en", required=True, help="Apartado")
    s.set_defaults(f=c_nuevo_proyecto)
    sub.add_parser("ayuda").set_defaults(f=lambda a: ap.print_help())

    args = ap.parse_args(argv)
    if not getattr(args, "f", None):
        ap.print_help()
        return 0
    try:
        args.f(args)
    except Error as e:
        print(str(e), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
