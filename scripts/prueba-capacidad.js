// Prueba de carga y capacidad del motor (diciembre de 2026).
//
// Llena la base LOCAL con el volumen esperado (por defecto 300 cuentas de 500
// marcas, más una cuenta grande de 5000, el tope por cuenta), mide y al final
// borra todo lo que creó. Nunca corre contra Neon: se niega si DATABASE_URL no
// es localhost.
//
// Uso (con PRUEBA_CAPACIDAD_LOCAL=si en el entorno; ver soloLocal):
//   npm run prueba-capacidad                       mide el motor y la base
//   npm run prueba-capacidad -- --servidor=http://localhost:3999
//                                                  además, carga HTTP contra el
//                                                  servidor local (levantarlo
//                                                  antes con PORT=3999)
//   npm run prueba-capacidad -- --limpiar          solo borra lo de una corrida
//                                                  anterior que se cortó
// Opciones: --cuentas=300 --marcas=500 --grande=5000 --usuarios=30 --segundos=60
//   --solo=CD  corre solo esas mediciones (la A tarda ~15 minutos)
//
// Qué mide (resultados y conclusiones en docs/capacidad.md):
//   A. El boletín diario contra TODAS las marcas (generarAlertasParaBoletin, lo
//      que corre el importador): tiempo, alertas y memoria.
//   B. La fila del servidor: alertas de marcas nuevas contra lo publicado en
//      plazo (generarAlertasParaMarcas): tiempo por marca y cuánto se demora el
//      resto del servidor mientras tanto (event loop).
//   C. La lectura: GET /alertas y /alertas/resumen con un año de alertas
//      acumuladas (alertas sintéticas: ~7 por marca).
//   D. (con --servidor) Varias personas usando la app a la vez, primero con el
//      motor quieto y después con una importación de 1000 marcas en la fila.
//
// Los datos sembrados son PÚBLICOS: denominaciones y clases de los boletines
// de DINAPI ya cargados, con titulares inventados ("TITULAR PRUEBA n") y
// correos @capacidad.invalid (un dominio que no existe, RFC 2606). Nada de
// esto toca datos de clientes.
import 'dotenv/config'
import { randomBytes } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import bcrypt from 'bcrypt'
import { crearDb } from '../db.js'
import { generarAlertasParaBoletin, generarAlertasParaMarcas } from '../services/alertas.js'
import { handleGetAlertas, handleResumenAlertas } from '../controllers/alertas.js'
import { COSTO_BCRYPT } from '../controllers/register.js'

const PREFIJO_CUENTA = 'Prueba de capacidad'
const DOMINIO = 'capacidad.invalid'
const HOSTS_LOCALES = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const TANDA = 1000
// Alertas sintéticas por marca para la medición C: unas 7 por marca y por año
// (medido con boletines reales: ~0,22 alertas por marca cada 1000 publicaciones,
// y DINAPI publica unas 32.000 por año).
const ALERTAS_POR_MARCA = 7

function opciones() {
    const valores = { cuentas: 300, marcas: 500, grande: 5000, usuarios: 30, segundos: 60, servidor: null, limpiar: false, solo: 'ABCD' }
    for (const arg of process.argv.slice(2)) {
        const [nombre, valor = ''] = arg.replace(/^--/, '').split('=')
        if (!Object.hasOwn(valores, nombre)) throw new Error(`Opción desconocida: ${arg}`)
        if (nombre === 'limpiar') valores.limpiar = true
        else if (nombre === 'servidor') {
            // Solo un servidor local (Case, B3): contra producción mandaría
            // logins fallidos con la IP del desarrollador, y por http en claro.
            if (!HOSTS_LOCALES.has(new URL(valor).hostname)) throw new Error('--servidor tiene que ser local (http://localhost:3999).')
            valores.servidor = valor.replace(/\/$/, '')
        } else if (nombre === 'solo') valores.solo = valor.toUpperCase()
        else {
            const n = Number(valor)
            if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new Error(`--${nombre} tiene que ser un entero entre 1 y 100000.`)
            valores[nombre] = n
        }
    }
    if (valores.usuarios > valores.cuentas) throw new Error('--usuarios no puede ser mayor que --cuentas.')
    return valores
}

// Tres resguardos para no correr nunca contra Neon (Case, M1):
// 1. una variable explícita, que no existe en Render ni en el .env de producción;
// 2. el host de la URL, sin `host` ni `hostaddr` en los parámetros: `pg` les da
//    prioridad sobre el hostname (postgresql://u:p@localhost/db?host=ep-x.neon.tech
//    se conecta a Neon);
// 3. ya conectado, la dirección del servidor de la base (soloLocalConectado).
// Un túnel a una base remota pasaría el 2 y el 3: para eso está el 1.
function soloLocal() {
    const error = (motivo) => new Error(`${motivo}: la prueba de capacidad solo corre contra una base local.`)
    if (process.env.PRUEBA_CAPACIDAD_LOCAL !== 'si') throw error('Falta PRUEBA_CAPACIDAD_LOCAL=si')
    const url = new URL(process.env.DATABASE_URL)
    if (!HOSTS_LOCALES.has(url.hostname)) throw error(`DATABASE_URL apunta a ${url.hostname}`)
    if (url.searchParams.has('host') || url.searchParams.has('hostaddr')) throw error('DATABASE_URL trae host o hostaddr en los parámetros')
}

async function soloLocalConectado(db) {
    const { rows: [fila] } = await db.raw('SELECT inet_server_addr() AS ip')
    // null: conexión por socket local
    if (fila.ip && !['127.0.0.1', '::1'].includes(fila.ip)) {
        throw new Error(`La base responde desde ${fila.ip}: la prueba de capacidad solo corre contra una base local.`)
    }
}

// ---------- Utilidades de medición ----------

const ms = (desde) => Math.round(performance.now() - desde)
const mb = (bytes) => Math.round(bytes / 1024 / 1024)
const percentil = (ordenados, p) => ordenados.length === 0 ? 0 : ordenados[Math.min(ordenados.length - 1, Math.floor(ordenados.length * p))]

// Mide memoria (pico de RSS y de heap) mientras corre `trabajo`. Funciona
// porque el motor cede el turno cada 20 ms y el intervalo llega a ejecutarse.
async function conMemoria(trabajo) {
    let rss = 0
    let heap = 0
    const tomar = () => {
        const m = process.memoryUsage()
        rss = Math.max(rss, m.rss)
        heap = Math.max(heap, m.heapUsed)
    }
    tomar()
    const intervalo = setInterval(tomar, 50)
    try {
        const resultado = await trabajo()
        tomar()
        return { resultado, rssMb: mb(rss), heapMb: mb(heap) }
    } finally {
        clearInterval(intervalo)
    }
}

// Mide cuánto se demora el event loop mientras corre `trabajo`: es lo que
// espera de más cualquier pedido que llegue al servidor en ese momento.
async function conEventLoop(trabajo) {
    const h = monitorEventLoopDelay({ resolution: 10 })
    h.enable()
    try {
        const resultado = await trabajo()
        return { resultado, p50: Math.round(h.percentile(50) / 1e6), p99: Math.round(h.percentile(99) / 1e6), max: Math.round(h.max / 1e6) }
    } finally {
        h.disable()
    }
}

// Generador pseudoaleatorio con semilla: dos corridas siembran lo mismo.
function aleatorio(semilla) {
    let s = semilla >>> 0
    return () => {
        s = (s + 0x6D2B79F5) >>> 0
        let t = s
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

// ---------- Siembra y limpieza ----------

// Las cuentas sembradas: nombre exacto "Prueba de capacidad n" y TODOS sus
// usuarios con correo @capacidad.invalid (Case, B1). Si una cuenta tiene el
// nombre pero no cumple lo otro, no se borra nada: no es de la prueba.
async function cuentasDePrueba(db) {
    const ids = await db('cuentas').whereRaw('nombre ~ ?', [`^${PREFIJO_CUENTA} [0-9]+$`]).pluck('id')
    if (ids.length === 0) return ids
    const ajenos = await db('users').whereIn('cuenta_id', ids).whereNot('email', 'like', `%@${DOMINIO}`).count('* as n').first()
    if (Number(ajenos.n) > 0) {
        throw new Error(`Hay cuentas llamadas "${PREFIJO_CUENTA} n" con usuarios que no son de la prueba: no se borra nada.`)
    }
    return ids
}

// Borra todo lo sembrado, en una transacción. Lo de la medición D (marcas
// importadas por HTTP, alertas generadas) cuelga de las mismas cuentas.
async function limpiar(db) {
    const inicio = performance.now()
    const cuentas = await cuentasDePrueba(db)
    if (cuentas.length === 0) return console.log('Nada que limpiar.')
    await db.transaction(async (trx) => {
        const marcas = trx('marcas').whereIn('cuenta_id', cuentas).select('id')
        const alertas = await trx('alertas').whereIn('marca_id', marcas).del()
        const borradas = await trx('marcas').whereIn('cuenta_id', cuentas).del()
        const emails = trx('users').whereIn('cuenta_id', cuentas).select('email')
        await trx('login').whereIn('email', emails).del()
        // Lo que el servidor pudo haber escrito al entrar o al pedir la cuota
        await trx('avisos_cuota_enviados').whereIn('cuenta_id', cuentas).del()
        await trx('users').whereIn('cuenta_id', cuentas).del()
        await trx('cuentas').whereIn('id', cuentas).del()
        console.log(`Limpieza: ${cuentas.length} cuentas, ${borradas} marcas y ${alertas} alertas borradas (${ms(inicio)} ms).`)
    })
}

// Marcas "de clientes" armadas con publicaciones reales: denominación, clase
// y signo como los de verdad, para que el motor trabaje como con una cartera
// real. Expediente propio (9 + número) para que nunca coincida con uno del
// boletín (eso descartaría el par antes de compararlo).
let siguienteExpediente = 0
function armarMarcas(fuente, cantidad, azar, titular) {
    return Array.from({ length: cantidad }, () => {
        const p = fuente[Math.floor(azar() * fuente.length)]
        siguienteExpediente += 1
        return {
            fecha_solicitud: p.fecha_publicacion,
            expediente: `9${String(siguienteExpediente).padStart(8, '0')}`,
            clase_niza: p.clase_niza,
            denominacion: p.denominacion,
            signo: p.signo,
            titular,
            pais: 'PY',
        }
    })
}

async function sembrar(db, { cuentas, marcas, grande, usuarios }, hash) {
    const inicio = performance.now()
    const fuente = await db('boletin_marcas')
        .select('fecha_publicacion', 'clase_niza', 'denominacion', 'signo')
        .whereNotNull('denominacion')
    const azar = aleatorio(20261210)
    // La cuenta 0 es la grande (5000 marcas, el tope por cuenta).
    const tamanios = [grande, ...Array(cuentas).fill(marcas)]
    const creadas = []
    for (const [i, cantidad] of tamanios.entries()) {
        const [cuenta] = await db('cuentas').insert({ nombre: `${PREFIJO_CUENTA} ${i}` }).returning('id')
        const email = `capacidad-${i}@${DOMINIO}`
        const [user] = await db('users')
            .insert({ name: `Prueba ${i}`, email, joined: new Date(), cuenta_id: cuenta.id })
            .returning('id')
        // Solo las que se usan en la medición D pueden entrar
        if (hash && i <= usuarios) await db('login').insert({ email, hash })
        const filas = armarMarcas(fuente, cantidad, azar, `TITULAR PRUEBA ${i}`)
            .map((m) => ({ ...m, user_id: user.id, cuenta_id: cuenta.id }))
        for (let j = 0; j < filas.length; j += TANDA) await db('marcas').insert(filas.slice(j, j + TANDA))
        creadas.push({ cuentaId: cuenta.id, email, cantidad })
    }
    const total = tamanios.reduce((a, b) => a + b, 0)
    console.log(`Siembra: ${creadas.length} cuentas, ${total} marcas (${ms(inicio)} ms).\n`)
    return { creadas, fuente, total }
}

// ---------- A. Boletín diario contra todas las marcas ----------

async function medirBoletin(db, totalMarcas) {
    console.log('A. Boletín diario contra todas las marcas (lo que corre el importador)')
    // El boletín más reciente (un día normal) y el más grande cargado (el peor día).
    const porFecha = await db('boletin_marcas').select('fecha_publicacion').count('* as n').groupBy('fecha_publicacion')
    const ordenadas = porFecha.map((f) => ({ fecha: f.fecha_publicacion, n: Number(f.n) })).sort((a, b) => a.fecha.localeCompare(b.fecha))
    const reciente = ordenadas.at(-1)
    const mayor = ordenadas.reduce((a, b) => (b.n > a.n ? b : a))
    const activas = Number((await db('marcas').join('cuentas', 'cuentas.id', 'marcas.cuenta_id').where('cuentas.estado', 'activa').count('* as n').first()).n)

    // generarAlertasParaBoletin compara contra TODAS las cuentas activas, también
    // las que ya había en la base local (Case, M2). Al terminar se borran las
    // alertas que esta medición les creó (id mayor al de antes): la base queda
    // como estaba. Las de las cuentas de prueba las borra limpiar().
    const { maximo: ultimaAntes } = await db('alertas').max('id as maximo').first()
    const resultados = []
    try {
        for (const { fecha, n } of reciente.fecha === mayor.fecha ? [reciente] : [reciente, mayor]) {
            const inicio = performance.now()
            const { resultado: alertas, rssMb, heapMb } = await conMemoria(() => generarAlertasParaBoletin(db, fecha))
            const duracion = ms(inicio)
            const pares = activas * n
            resultados.push({ fecha, publicaciones: n, activas, duracion, alertas, rssMb, heapMb, usPorPar: (duracion * 1000) / pares })
            console.log(`   ${fecha}: ${n} publicaciones x ${activas} marcas = ${(pares / 1e6).toFixed(1)} M pares`)
            console.log(`   ${(duracion / 1000).toFixed(1)} s, ${alertas} alertas nuevas, ${((duracion * 1000) / pares).toFixed(1)} µs por par, pico de memoria ${rssMb} MB (heap ${heapMb} MB)`)
        }
    } finally {
        const deLaPrueba = db('marcas').whereIn('cuenta_id', await cuentasDePrueba(db)).select('id')
        const ajenas = await db('alertas').where('id', '>', ultimaAntes ?? 0).whereNotIn('marca_id', deLaPrueba).del()
        if (ajenas > 0) console.log(`   (borradas ${ajenas} alertas que la medición les creó a cuentas que no son de prueba)`)
    }
    // Proyección lineal al tope teórico (300 cuentas x 5000 marcas)
    const peor = resultados.at(-1)
    const tope = 300 * 5000
    console.log(`   Proyección del peor día con ${totalMarcas} marcas: ${((peor.usPorPar * peor.publicaciones * totalMarcas) / 1e6 / 60).toFixed(1)} min;`
        + ` con el tope teórico (${tope} marcas): ${((peor.usPorPar * peor.publicaciones * tope) / 1e6 / 60).toFixed(0)} min.\n`)
    return resultados
}

// ---------- B. La fila del servidor: marcas nuevas contra lo publicado en plazo ----------

async function medirFila(db, cuentaGrande) {
    console.log('B. Alertas de marcas nuevas (la fila del servidor)')
    const muestra = await db('marcas').where('cuenta_id', cuentaGrande).orderBy('id').limit(200).pluck('id')
    // La primera llamada arma el caché de publicaciones en plazo: se mide aparte.
    const inicioCache = performance.now()
    await generarAlertasParaMarcas(db, muestra.slice(0, 1))
    const conCache = ms(inicioCache)

    const inicio = performance.now()
    const { resultado: alertas, p50, p99, max } = await conEventLoop(() => generarAlertasParaMarcas(db, muestra.slice(1)))
    const duracion = ms(inicio)
    const porMarca = duracion / (muestra.length - 1)
    console.log(`   Primera marca (arma el caché de lo publicado en plazo): ${conCache} ms`)
    console.log(`   ${muestra.length - 1} marcas: ${(duracion / 1000).toFixed(1)} s, ${Math.round(porMarca)} ms por marca, ${alertas} alertas`)
    console.log(`   Demora del event loop mientras tanto: p50 ${p50} ms, p99 ${p99} ms, máx ${max} ms`)
    console.log(`   Proyección: una importación de 1000 marcas, ${((porMarca * 1000) / 60000).toFixed(1)} min;`
        + ` la fila llena (5000), ${((porMarca * 5000) / 60000).toFixed(1)} min.\n`)
    return { porMarca, conCache, eventLoop: { p50, p99, max } }
}

// ---------- C. Lectura con un año de alertas ----------

// Alertas sintéticas: cada marca de prueba contra ~7 publicaciones elegidas
// por módulo (barato y repetible; ORDER BY random() por marca tardaría minutos).
async function sembrarAlertas(db, cuentas) {
    const inicio = performance.now()
    const publicaciones = Number((await db('boletin_marcas').count('* as n').first()).n)
    const modulo = Math.max(1, Math.round(publicaciones / ALERTAS_POR_MARCA))
    const r = await db.raw(`
        INSERT INTO alertas (marca_id, boletin_marca_id, score, nivel, motivos, relacion_clase)
        SELECT m.id, b.id, 70 + (m.id + b.id) % 30, CASE WHEN (m.id + b.id) % 30 >= 15 THEN 'alta' ELSE 'media' END,
               '{Fonética}', 'misma'
        FROM marcas m
        JOIN boletin_marcas b ON b.id % ? = m.id % ?
        WHERE m.cuenta_id = ANY(?)
        ON CONFLICT (marca_id, boletin_marca_id) DO NOTHING`, [modulo, modulo, cuentas])
    await db.raw('ANALYZE alertas')
    const total = Number((await db('alertas').count('* as n').first()).n)
    console.log(`   Alertas sintéticas: ${r.rowCount} (la tabla queda con ${total}) en ${ms(inicio)} ms`)
    // Cuánto ocupa cada tabla, con sus índices (en Neon el espacio se paga por GB)
    const tamanios = await db.raw(`SELECT relname AS tabla, pg_total_relation_size(oid) AS bytes FROM pg_class
        WHERE relname IN ('alertas', 'marcas', 'boletin_marcas') ORDER BY relname`)
    const filas = { alertas: total, marcas: Number((await db('marcas').count('* as n').first()).n) }
    for (const { tabla, bytes } of tamanios.rows) {
        const porFila = filas[tabla] ? `, ${Math.round(Number(bytes) / filas[tabla])} bytes por fila` : ''
        console.log(`   Tamaño de ${tabla}: ${mb(Number(bytes))} MB${porFila}`)
    }
}

// Llama al controlador como lo haría Express, con una respuesta falsa.
async function llamar(handler, cuentaId, db) {
    let cuerpo
    let codigo = 200
    const res = { status(c) { codigo = c; return this }, json(b) { cuerpo = b; return this } }
    const inicio = performance.now()
    await handler({ cuentaId, userId: 0 }, res, db)
    const duracion = ms(inicio)
    if (codigo !== 200) throw new Error(`${handler.name} respondió ${codigo}`)
    return { duracion, cuerpo, bytes: Buffer.byteLength(JSON.stringify(cuerpo)) }
}

async function medirLectura(db, creadas) {
    console.log('C. Lectura con un año de alertas acumuladas')
    await sembrarAlertas(db, creadas.map((c) => c.cuentaId))
    const resultados = []
    for (const { cuentaId, cantidad } of [creadas[0], creadas[1]]) {
        await llamar(handleGetAlertas, cuentaId, db) // calentar
        const lista = await llamar(handleGetAlertas, cuentaId, db)
        const resumen = await llamar(handleResumenAlertas, cuentaId, db)
        resultados.push({ marcas: cantidad, alertas: lista.cuerpo.length, listaMs: lista.duracion, kb: Math.round(lista.bytes / 1024), resumenMs: resumen.duracion })
        console.log(`   Cuenta de ${cantidad} marcas: GET /alertas ${lista.cuerpo.length} alertas, ${lista.duracion} ms, ${Math.round(lista.bytes / 1024)} KB sin comprimir; /alertas/resumen ${resumen.duracion} ms`)
    }
    console.log('')
    return resultados
}

// ---------- D. Carga HTTP contra el servidor local ----------

async function pedir(servidor, ruta, { token, metodo = 'GET', cuerpo } = {}) {
    const inicio = performance.now()
    try {
        const r = await fetch(servidor + ruta, {
            method: metodo,
            headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
            body: cuerpo && JSON.stringify(cuerpo),
        })
        const datos = await r.json().catch(() => null)
        return { status: r.status, duracion: performance.now() - inicio, datos }
    } catch {
        return { status: 0, duracion: performance.now() - inicio, datos: null }
    }
}

// Lo que hace una persona en la app: mira el contador, las alertas, busca en
// boletines y abre sus marcas. Con una pausa de 0,2 a 1 s entre clics (una
// persona real tarda más: esto es más exigente que el uso normal).
const ACCIONES = [
    ['GET /alertas/resumen', (s, t) => pedir(s, '/alertas/resumen', { token: t })],
    ['GET /alertas', (s, t) => pedir(s, '/alertas', { token: t })],
    ['GET /marcas', (s, t) => pedir(s, '/marcas', { token: t })],
    ['POST /boletines/marcas/buscar', (s, t, azar) => pedir(s, '/boletines/marcas/buscar', {
        token: t, metodo: 'POST',
        cuerpo: { pagina: 1 + Math.floor(azar() * 20), filtros: azar() < 0.5 ? [{ campo: 'denominacion', valor: ['CAFE', 'SAN', 'MAX', 'PRO', 'LA'][Math.floor(azar() * 5)] }] : [] },
    })],
]

async function simularPersonas(servidor, tokens, segundos) {
    const tiempos = new Map(ACCIONES.map(([nombre]) => [nombre, []]))
    const errores = new Map()
    const fin = Date.now() + segundos * 1000
    await Promise.all(tokens.map(async (token, i) => {
        const azar = aleatorio(i + 1)
        while (Date.now() < fin) {
            const [nombre, accion] = ACCIONES[Math.floor(azar() * ACCIONES.length)]
            const r = await accion(servidor, token, azar)
            if (r.status === 200) tiempos.get(nombre).push(r.duracion)
            else errores.set(`${nombre} → ${r.status}`, (errores.get(`${nombre} → ${r.status}`) ?? 0) + 1)
            await new Promise((ok) => setTimeout(ok, 200 + azar() * 800))
        }
    }))
    const resumen = {}
    for (const [nombre, lista] of tiempos) {
        const ordenados = lista.sort((a, b) => a - b)
        resumen[nombre] = { pedidos: lista.length, p50: Math.round(percentil(ordenados, 0.5)), p95: Math.round(percentil(ordenados, 0.95)), max: Math.round(ordenados.at(-1) ?? 0) }
        console.log(`   ${nombre.padEnd(30)} ${String(lista.length).padStart(5)} pedidos  p50 ${resumen[nombre].p50} ms  p95 ${resumen[nombre].p95} ms  máx ${resumen[nombre].max} ms`)
    }
    for (const [clave, n] of errores) console.log(`   ERROR ${clave}: ${n}`)
    return { resumen, errores: Object.fromEntries(errores) }
}

async function medirServidor(db, servidor, creadas, usuarios, segundos, password, fuente) {
    console.log(`D. ${usuarios} personas usando la app a la vez (${servidor})`)
    if ((await pedir(servidor, '/')).status !== 200) throw new Error(`El servidor no responde en ${servidor}. Levantarlo con PORT=3999 npm run dev.`)

    // Entran de a una, como en la realidad. Todas en el mismo instante y desde
    // la misma IP las frena limitadorLogin (10 por IP): cuenta cada pedido al
    // llegar y descuenta los exitosos recién al terminar. Ver docs/capacidad.md.
    const logins = []
    for (const c of creadas.slice(1, usuarios + 1)) {
        const r = await pedir(servidor, '/signin', { metodo: 'POST', cuerpo: { email: c.email, password } })
        if (r.status !== 200) throw new Error(`Falló el login de ${c.email} (status ${r.status}).`)
        logins.push(r)
    }
    const duraciones = logins.map((r) => r.duracion).sort((a, b) => a - b)
    console.log(`   Login (bcrypt): p50 ${Math.round(percentil(duraciones, 0.5))} ms, máx ${Math.round(duraciones.at(-1))} ms`)
    const tokens = logins.map((r) => r.datos.token)

    console.log(`   Con el motor quieto (${segundos} s):`)
    const quieto = await simularPersonas(servidor, tokens, segundos)

    // La cuenta grande entra e importa 1000 marcas: la fila trabaja ~2 minutos
    const login = await pedir(servidor, '/signin', { metodo: 'POST', cuerpo: { email: creadas[0].email, password } })
    const marcas = armarMarcas(fuente, 1000, aleatorio(7), 'TITULAR PRUEBA 0')
    // La cuenta grande ya está en el tope (5000): se le borran 1000 para que entren
    await db('marcas').whereIn('id', db('marcas').where('cuenta_id', creadas[0].cuentaId).orderBy('id', 'desc').limit(1000).select('id')).del()
    const importacion = await pedir(servidor, '/marcas/bulk', { token: login.datos.token, metodo: 'POST', cuerpo: { marcas } })
    if (importacion.status !== 201 && importacion.status !== 200) throw new Error(`La importación respondió ${importacion.status}: ${JSON.stringify(importacion.datos)}`)
    console.log(`   Importación de 1000 marcas: respondió en ${Math.round(importacion.duracion)} ms. Con el motor trabajando (${segundos} s):`)
    const ocupado = await simularPersonas(servidor, tokens, segundos)
    console.log('')
    return { quieto, ocupado }
}

// ---------- Programa ----------

async function main() {
    const opc = opciones()
    soloLocal()
    const db = crearDb()
    try {
        await soloLocalConectado(db)
        await limpiar(db) // lo que haya quedado de una corrida cortada
        if (opc.limpiar) return

        // La contraseña de las cuentas de prueba: al azar, vive solo en memoria
        const password = opc.servidor ? randomBytes(24).toString('base64url') : null
        const hash = password ? await bcrypt.hash(password, COSTO_BCRYPT) : null
        // La siembra va dentro del try (Case, B2): si falla a la mitad, se limpia igual
        try {
            const { creadas, fuente, total } = await sembrar(db, opc, hash)
            if (opc.solo.includes('A')) await medirBoletin(db, total)
            if (opc.solo.includes('B')) await medirFila(db, creadas[0].cuentaId)
            if (opc.solo.includes('C')) await medirLectura(db, creadas)
            if (opc.servidor && opc.solo.includes('D')) await medirServidor(db, opc.servidor, creadas, opc.usuarios, opc.segundos, password, fuente)
        } finally {
            // Si quedó un trabajo en la fila del servidor (medición D), sus
            // alertas fallan por la clave foránea al borrar: no pasa nada.
            await limpiar(db)
        }
    } finally {
        await db.destroy()
    }
}

main().catch((err) => {
    console.error(err.message)
    process.exit(1)
})
