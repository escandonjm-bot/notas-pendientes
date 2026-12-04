// Conexión con Firebase: inicio de sesión con Google y base de datos Firestore.
// La página (index.html) no conoce Firebase: recibe acá un "adaptador" con la misma forma
// que usaba en claude.ai (collection(...).doc(...).set/delete, onSnapshot, where, get).
//
// Cada persona guarda todo bajo usuarios/<su uid>/..., y las reglas de Firestore
// (ver reglas-firestore.txt) impiden que nadie más lo lea o lo escriba.
import { firebaseConfig } from './firebase-config.js';

const V = '10.14.1';
const URL = (m) => `https://www.gstatic.com/firebasejs/${V}/firebase-${m}.js`;

async function arrancar() {
  if (!firebaseConfig || !firebaseConfig.apiKey) {
    window.npSinFirebase?.('falta configurar Firebase');
    return;
  }
  const [{ initializeApp }, auth, fs] = await Promise.all([
    import(URL('app')), import(URL('auth')), import(URL('firestore')),
  ]);
  const app = initializeApp(firebaseConfig);

  // Caché persistente: la app abre y deja editar sin señal; los cambios se suben al volver la conexión.
  const base = fs.initializeFirestore(app, {
    localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }),
    ignoreUndefinedProperties: true,
  });
  const a = auth.getAuth(app);
  const proveedor = new auth.GoogleAuthProvider();
  proveedor.setCustomParameters({ prompt: 'select_account' });

  const entrar = async () => {
    try {
      await auth.signInWithPopup(a, proveedor);
    } catch (e) {
      // Si el navegador bloquea la ventana emergente, se hace en la misma pestaña.
      if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) {
        await auth.signInWithRedirect(a, proveedor);
      } else throw e;
    }
  };
  const salir = async () => { await auth.signOut(a); location.reload(); };

  let conectado = false;
  auth.onAuthStateChanged(a, (u) => {
    if (u && !conectado) { conectado = true; window.npConectar(adaptador(fs, base, u.uid), u, salir); }
    else if (!u) window.npPedirIngreso(entrar);
  });
}

function adaptador(fs, base, uid) {
  const col = (c) => fs.collection(base, 'usuarios', uid, c);
  const envolver = (s) => ({
    docs: s.docs.map((d) => ({ id: d.id, data: () => d.data() })),
    metadata: { fromCache: s.metadata.fromCache, hasPendingWrites: s.metadata.hasPendingWrites },
  });
  const consulta = (ref) => ({
    where: (campo, op, valor) => consulta(fs.query(ref, fs.where(campo, op, valor))),
    onSnapshot: (alDato, alError) => fs.onSnapshot(ref, (s) => alDato(envolver(s)), alError),
    get: async () => envolver(await fs.getDocs(ref)),
  });
  // setDoc no se espera: Firestore lo guarda en el teléfono al instante y lo sube cuando puede.
  // Si el servidor lo rechaza, el error se muestra en la página.
  const avisar = (e) => window.npErrorGuardado?.(e);
  return {
    collection: (c) => ({
      ...consulta(col(c)),
      doc: (id) => ({
        set: async (datos) => { fs.setDoc(fs.doc(col(c), id), datos).catch(avisar); },
        delete: async () => { fs.deleteDoc(fs.doc(col(c), id)).catch(avisar); },
      }),
    }),
  };
}

arrancar().catch((e) => window.npSinFirebase?.('no se pudo cargar Firebase: ' + (e && (e.code || e.message) || 'error')));
