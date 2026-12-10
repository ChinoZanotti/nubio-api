import 'dotenv/config'
import express from 'express'
import bcrypt from 'bcrypt'
import { crearDb } from './db.js'
import { handleRegister } from './controllers/register.js'
import { handleSignin } from './controllers/signin.js'
import { handleMe, handleUpdateMe, handleCambiarPassword } from './controllers/me.js'
import { crearRequireAuth } from './middleware/requireAuth.js'
import { limitadorActivacionCuenta, limitadorOlvidoIp, limitadorOlvidoCorreo, limitadorLogin, limitadorRegistro, limitadorGeneral, limitadorUsuario, limitadorImportacion, limitadorBoletines, limitadorBoletinesSesion, limitadorCambioPassword, limitadorEscrituraMarcas, limitadorErroresNavegador } from './middleware/rateLimit.js'
import { crearLimiteSimultaneo } from './middleware/simultaneos.js'
import { corsPorRuta, helmetNubio, panelConfigurado, origenesSeSolapan } from './middleware/seguridad.js'
import { configuracionTokenOperadorOk } from './utils/tokenOperador.js'
import { configuracionCifradoOk } from './utils/cifrado.js'
import { crearRutasAdmin } from './routes/admin.js'
import { handleVerActivacionCuenta, handleActivarCuenta } from './controllers/activarCuenta.js'
import { rutaNoEncontrada, manejarErrores } from './middleware/errores.js'
import { verificarConfiguracion, verificarToken } from './utils/token.js'
import { crearHandlerErroresNavegador, sesionDelToken, parserErroresNavegador, RUTAS_ERRORES_NAVEGADOR } from './controllers/erroresNavegador.js'
import { handleGetMarcas, handleCreateMarca, handleCreateMarcasBulk, handleUpdateMarca, handleDeleteMarca } from './controllers/marcas.js'
import { handleBuscarBoletinMarcas } from './controllers/boletines.js'
import { handleGetAlertas, handleResumenAlertas, handleUpdateAlerta } from './controllers/alertas.js'
import { handleCuotaCliente } from './controllers/cuota.js'
import { handleOlvidePassword } from './controllers/olvidePassword.js'
import { programarAvisosCuota } from './services/avisosCuota.js'
import { correoConfigurado, modoConsola, enviarCorreo } from './services/correo.js'
import { crearAvisoErrores } from './services/avisoErrores.js'
import { reservarCupoAvisoErrores } from './services/cupoCorreos.js'
import { avisarErroresCon, registrarError, describirError } from './utils/log.js'
import { esPrueba, baseDeOtroEntorno, comprobarConfiguracionEntorno, listaPermitidos } from './utils/entorno.js'

// `db` y `servidor` se crean más abajo; los usan el aviso y la salida, que
// pueden correr antes (un error al arrancar): por eso `let` y no `const`.
let db = null
let servidor = null

// Aviso de errores por correo (services/avisoErrores.js): con AVISO_ERRORES_PARA
// (el correo del desarrollador) y Resend configurado (o, en tu PC, con
// CORREO_CONSOLA=si: el aviso se escribe en la consola). Va primero, antes que
// cualquier cosa que pueda fallar. El tope diario se cuenta en la base; si la
// base todavía no existe o no contesta, en memoria.
const avisoErrores = process.env.AVISO_ERRORES_PARA && (correoConfigurado() || modoConsola())
    ? crearAvisoErrores({
        para: process.env.AVISO_ERRORES_PARA,
        enviar: enviarCorreo,
        reservar: async (tope) => {
            if (!db) throw new Error('sin base todavía')
            return reservarCupoAvisoErrores(db, tope)
        },
    })
    : null
if (avisoErrores) avisarErroresCon(avisoErrores.anotar)
console.log(`Aviso de errores por correo: ${avisoErrores ? 'encendido' : 'apagado (falta AVISO_ERRORES_PARA o RESEND_API_KEY)'}`)

// Entorno de prueba (utils/entorno.js): la configuración tiene que cerrar
// (ENTORNO y las direcciones de los sitios; Case, M1). Con Resend
// configurado, la lista de a quién se le puede escribir es obligatoria: sin
// ella no saldría ningún correo, y es más claro que no arranque a que falle
// cada envío en silencio.
comprobarConfiguracionEntorno()
if (esPrueba()) {
    const permitidos = listaPermitidos().length
    if (correoConfigurado() && permitidos === 0) {
        throw new Error('Entorno de prueba: falta CORREOS_PERMITIDOS (a quién se le puede mandar un correo).')
    }
    console.log(`Entorno: PRUEBA (correos solo a ${permitidos} direcciones o dominios permitidos)`)
}

// Salir mandando antes lo que el aviso tenga pendiente: deja de aceptar
// pedidos (lo que está en curso termina), vacía el aviso y sale. Si el correo
// tarda, a los 10 s sale igual.
let saliendo = false
function salir(codigo) {
    if (saliendo) return
    saliendo = true
    servidor?.close()
    setTimeout(() => process.exit(codigo), 10_000).unref()
    Promise.resolve(avisoErrores?.vaciar()).finally(() => process.exit(codigo))
}

// Un error que no atrapó nadie. Sin estos handlers, Node escribe el error y
// termina el proceso (Render lo vuelve a levantar), y nadie se entera. Se
// registra, se manda el aviso sin esperar la ventana y se termina igual: el
// proceso puede haber quedado en un estado roto, mejor empezar de cero.
// Al log va también el stack, sin su primera línea (repite el mensaje, que en
// algunos errores trae el dato rechazado; Case, M2): sin él no se sabe dónde
// pasó. Al correo, no.
function terminarPorError(contexto, err) {
    registrarError(contexto, err)
    const frames = String(err?.stack ?? '').split('\n').slice(1).join('\n')
    if (frames) console.error(`${contexto} (stack):\n${frames}`)
    salir(1)
}
process.on('uncaughtException', (err) => terminarPorError('Error sin atrapar', err))
process.on('unhandledRejection', (err) => terminarPorError('Promesa rechazada sin atrapar', err))
// Render manda SIGTERM en cada deploy: lo que esperaba la ventana sale antes (Case, I2)
process.on('SIGTERM', () => salir(0))

// Sin JWT_SECRET no se pueden firmar ni verificar tokens: cortamos al arrancar.
verificarConfiguracion()

// Panel comercial (etapa 2): se enciende solo si están sus tres variables
// (ADMIN_FRONTEND_URL, ADMIN_JWT_SECRET distinta de JWT_SECRET y
// ADMIN_CIFRADO_KEY). Si falta alguna, las rutas /admin no existen (404): el
// panel queda apagado, nunca a medias. Si está la URL pero falla un secreto,
// no arranca: es un error de configuración que hay que ver.
const conPanel = panelConfigurado()
if (conPanel && !(configuracionTokenOperadorOk() && configuracionCifradoOk())) {
    throw new Error('Panel comercial: ADMIN_FRONTEND_URL está definido, pero falta ADMIN_JWT_SECRET (distinta de JWT_SECRET) o ADMIN_CIFRADO_KEY.')
}
if (conPanel && origenesSeSolapan()) {
    throw new Error('Panel comercial: ADMIN_FRONTEND_URL no puede ser la misma dirección que FRONTEND_URL (el panel va en otro sitio).')
}
console.log(`Panel comercial: ${conPanel ? 'encendido' : 'apagado (sin ADMIN_FRONTEND_URL)'}`)

// Conexión a Postgres: config compartida con los scripts (ver db.js).
db = crearDb()

// requireAuth necesita la base: además de la firma del token, revisa que su
// versión siga vigente (que no se haya cambiado la contraseña después).
const requireAuth = crearRequireAuth(db)

// Toda ruta con datos lleva `conSesion`: primero el token (requireAuth deja
// req.userId) y después el límite por usuario, que necesita ese id.
// Express acepta un array de middlewares donde va uno solo.
const conSesion = [requireAuth, limitadorUsuario]

// Registro cerrado salvo REGISTRO_ABIERTO=true (noviembre 2026). Hasta que haya
// roles, cualquiera con la URL podía crearse una cuenta; las cuentas del
// estudio ya existen. Cerrado por defecto: si falta la variable, queda cerrado.
const registroAbierto = process.env.REGISTRO_ABIERTO === 'true'

// Búsquedas de Boletines EN CURSO por usuario (M1 de la revisión de los
// límites). Cada una usa 3 de las 10 conexiones del pool: con 3 a la vez, un
// usuario ocupa como mucho 9 y nunca deja sin conexión al login. Alcanza para 3
// personas: el frontend cancela la búsqueda anterior antes de pedir otra.
const turnoBusqueda = crearLimiteSimultaneo({
    maximo: 3,
    mensaje: 'Hay otras búsquedas en curso. Esperá un momento y volvé a probar.',
})

const app = express()

// En Render el pedido no llega directo. Medido en noviembre 2026:
//   cliente → Cloudflare → balanceador de Render (10.x) → proxy local (::1) → Express
// Cada proxy agrega a X-Forwarded-For la IP de quien le pasó el pedido. Express
// recorre la lista de derecha a izquierda salteando tantos saltos como le digamos
// que confíe: con 3 llega a la IP que escribió Cloudflare, la real del cliente.
// Con 1 se quedaba en la del balanceador, igual para todos: el rate limit
// bloqueaba a todos los usuarios juntos.
// No usar `true` ni un número mayor: confiaría en IPs que puso el cliente, que
// podría inventar una distinta en cada pedido y saltarse el límite.
// Si Render cambia su infraestructura, volver a medir (ver CLAUDE.md).
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 3))
// Rutas que distinguen mayúsculas: /ADMIN/... no es /admin/... (Case, M1 de la
// etapa 2). Las de la app son todas en minúscula: no cambia nada para ellas.
app.set('case sensitive routing', true)

// Orden: helmet primero (headers de seguridad en TODAS las respuestas, incluso
// errores y 429), después CORS (antes del limitador, para que el 429 lleve el
// header CORS y el frontend pueda leer el mensaje), después el limitador.
// corsPorRuta lee FRONTEND_URL (y corta el arranque si no está) y, con el
// panel encendido, ADMIN_FRONTEND_URL para las rutas /admin.
app.use(helmetNubio())
app.use(corsPorRuta({ conPanel }))

// Chequeo de salud: lo llaman Render (Health Check Path) y el monitor externo.
// Va ANTES del limitador: si cayera en un 429, Render creería que el servidor
// está caído. No toca la base, así que no hay nada que proteger.
app.get('/', (req, res) => {
    res.json({ status: 'ok', message: 'API funcionando' })
})

app.use(limitadorGeneral)
// Los errores del navegador no pasan por este parser: leen con uno de 2 kb
// en su ruta, después del limitador (controllers/erroresNavegador.js)
const parserJson = express.json({ limit: '1mb' })
app.use((req, res, next) => (RUTAS_ERRORES_NAVEGADOR.includes(req.path) ? next() : parserJson(req, res, next)))
// En Express 5, si el pedido no trae Content-Type: application/json, req.body
// queda undefined y cualquier `req.body.algo` tira un TypeError (500). Con un
// objeto vacío, los controladores validan como siempre y responden 400.
// Va acá, para todas las rutas: así ninguna nueva puede olvidárselo.
app.use((req, res, next) => {
    req.body ??= {}
    next()
})

// --- Rutas públicas (no piden token) ---
// El limitador va antes del handler: si la IP se pasó, responde 429 y no se
// llega a correr bcrypt ni a tocar la base.
app.post('/signin', limitadorLogin, (req, res) => handleSignin(req, res, db, bcrypt));
app.post('/register', (req, res, next) => {
    if (registroAbierto) return next()
    res.status(403).json({ error: 'El registro de cuentas nuevas está cerrado.' })
}, limitadorRegistro, (req, res) => handleRegister(req, res, db, bcrypt));

// --- Rutas protegidas ---
// conSesion (requireAuth + limitadorUsuario) va como segundo argumento: Express
// lo corre antes del handler. Si el token falta o no es válido, responde 401 y
// el handler no se ejecuta. Toda ruta nueva que maneje datos tiene que llevarlo.

app.get('/me', conSesion, (req, res) => handleMe(req, res, db))
app.patch('/me', conSesion, (req, res) => handleUpdateMe(req, res, db))
// El limitador va después de conSesion: cuenta por sesión (req.sesionId).
app.post('/me/password', conSesion, limitadorCambioPassword, (req, res) => handleCambiarPassword(req, res, db, bcrypt))

// Marcas
app.get('/marcas', conSesion, (req, res) => handleGetMarcas(req, res, db))
// limitadorEscrituraMarcas: alta, edición y borrado de a una (cuenta solo lo
// que hace trabajar al motor o borra; ver middleware/rateLimit.js).
app.post('/marcas', conSesion, limitadorEscrituraMarcas, (req, res) => handleCreateMarca(req, res, db))
// limitadorImportacion va después de conSesion: cuenta por usuario (req.userId).
app.post('/marcas/bulk', conSesion, limitadorImportacion, (req, res) => handleCreateMarcasBulk(req, res, db))
// Editar manda la marca completa; PATCH y no PUT porque es lo que ya permite
// CORS (como /me y /alertas).
app.patch('/marcas/:id', conSesion, limitadorEscrituraMarcas, (req, res) => handleUpdateMarca(req, res, db))
app.delete('/marcas/:id', conSesion, limitadorEscrituraMarcas, (req, res) => handleDeleteMarca(req, res, db))

// Boletines DINAPI: los datos son públicos, pero la consulta es pesada.
// Se protege para que no la pueda martillar cualquiera.
// POST y no GET: la búsqueda va en el cuerpo, que no queda en los logs de acceso.
app.post('/boletines/marcas/buscar', conSesion, limitadorBoletinesSesion, limitadorBoletines, (req, res) =>
    turnoBusqueda(req, res, () => handleBuscarBoletinMarcas(req, res, db)))

// Alertas
app.get('/alertas', conSesion, (req, res) => handleGetAlertas(req, res, db))
// Contador del menú del frontend: { nuevas, urgentes }, sin traer las alertas.
app.get('/alertas/resumen', conSesion, (req, res) => handleResumenAlertas(req, res, db))
app.patch('/alertas/:id', conSesion, (req, res) => handleUpdateAlerta(req, res, db))

// Aviso de cuota (panel comercial, etapa 4): { estado, pagado_hasta, dias } de
// la cuenta del token. Existe aunque el panel esté apagado (sin pagos, dice
// 'sin_pagos'); necesita sql/017.
app.get('/cuenta/cuota', conSesion, (req, res) => handleCuotaCliente(req, res, db))

// Errores de la pantalla (controllers/erroresNavegador.js): pública, con su
// límite por IP; solo con un token válido de la app pasa al aviso por correo.
app.post('/errores-navegador', limitadorErroresNavegador, parserErroresNavegador, crearHandlerErroresNavegador({
    app: 'app',
    quien: sesionDelToken((t) => { const s = verificarToken(t); return s ? `cuenta ${s.userId}` : null }),
}))

// --- Panel comercial (etapa 2): router aparte, ver routes/admin.js ---
if (conPanel) app.use('/admin', crearRutasAdmin(db, bcrypt))

// Activación de clientes (etapa 3): el link que genera el panel. Públicas y de
// la APP (CORS de FRONTEND_URL): el cliente crea su contraseña en Nubio. Solo
// con el panel encendido (el token se verifica con ADMIN_CIFRADO_KEY).
// Sin caché (Case, I3): devuelven el nombre y el correo del cliente.
const sinCache = (req, res, next) => { res.set('Cache-Control', 'no-store'); next() }
if (conPanel) {
    app.use('/activar-cuenta', sinCache)
    app.post('/activar-cuenta/ver', limitadorActivacionCuenta, (req, res) => handleVerActivacionCuenta(req, res, db))
    app.post('/activar-cuenta', limitadorActivacionCuenta, (req, res) => handleActivarCuenta(req, res, db, bcrypt))
    // "Olvidé mi contraseña" (correos): el link usa la misma clave que los de activación
    app.post('/olvide-password', sinCache, limitadorOlvidoIp, limitadorOlvidoCorreo, (req, res) => handleOlvidePassword(req, res, db))
}

// --- Al final, siempre: lo que no atendió ninguna ruta ---
app.use(rutaNoEncontrada)
app.use(manejarErrores)

const PORT = process.env.PORT || 3000

function arrancar() {
    servidor = app.listen(PORT, () => {
        console.log(`App is running on port ${PORT}`)
        console.log(`Correos: ${correoConfigurado() ? 'con Resend' : modoConsola() ? 'se escriben en la consola (CORREO_CONSOLA=si)' : 'APAGADOS: falta RESEND_API_KEY'}`)
    })

    // Aviso de cuota por correo (services/avisosCuota.js): cada 6 horas, de 8 a 20
    // de Paraguay. Solo con el panel (es donde se registran los pagos).
    if (conPanel && process.env.AVISOS_CUOTA !== 'no') programarAvisosCuota(db)
}

// Antes de atender un solo pedido, se comprueba que la base sea la de este
// entorno, en los dos sentidos (utils/entorno.js; Case, M2): la API de prueba
// no trabaja sobre producción, y producción no trabaja sobre la base de
// prueba. Si no lo es, la API no arranca: Render da el deploy por fallido,
// sigue sirviendo la versión anterior y avisa por correo.
// Si la base no contesta: prueba no arranca (falla cerrado); producción sí,
// como antes de este chequeo (que Neon tarde en despertar no puede dejar a
// los clientes sin servicio).
const ESPERA_REVISION_MS = 15_000
Promise.race([
    baseDeOtroEntorno(db),
    new Promise((_, rechazar) => setTimeout(() => rechazar(new Error('la base no contestó a tiempo')), ESPERA_REVISION_MS).unref()),
]).then((problema) => {
    if (!problema) return arrancar()
    console.error(`${problema} La API no arranca.`)
    process.exit(1)
}, (err) => {
    if (esPrueba()) {
        console.error(`Entorno de prueba: no se pudo revisar la base (${describirError(err)}). La API no arranca.`)
        process.exit(1)
    }
    registrarError('Arranque (revisar el entorno de la base)', err)
    arrancar()
})