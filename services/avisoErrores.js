// Aviso de errores por correo (monitoreo, diciembre de 2026).
//
// Hasta ahora los errores de producción solo se veían buscando en los logs de
// Render. Con esto, cada registrarError del servidor le llega por correo al
// desarrollador (AVISO_ERRORES_PARA, en Render). Se eligió Resend, que ya se
// usa, en vez de un servicio de monitoreo (Sentry, Better Stack): no suma
// otro tercero con datos del sistema.
//
// Qué lleva el correo: el contexto ("GET /alertas"), cuántas veces pasó, a
// qué hora y la descripción de describirError (utils/log.js), la misma que va
// al log, más estrecha todavía (paraCorreo): sin textos entre comillas ni
// direcciones de correo, que algunos errores de Node repiten del dato que
// recibieron (Case, B1). Nada del pedido (cuerpo, usuario, IP). Resend guarda
// el contenido 30 días. Solo texto plano: el contexto puede traer una ruta
// escrita por cualquiera (middleware/errores.js), y se corta a 120 caracteres.
//
// Para no inundar la casilla ni gastar el cupo de Resend:
// - el primer error sale enseguida; los que llegan después esperan la ventana
//   y van juntos, agrupados por contexto. La ventana crece con cada correo del
//   día (30 min, 1 h, 2 h, 4 h como mucho): un error que se repite sin parar no
//   gasta los 10 en pocas horas y deja sin aviso al resto del día (Case, B2);
// - TOPE_DIARIO correos por día (de Paraguay); el último lo avisa. Después,
//   solo quedan en los logs. El tope se cuenta en la base (`reservar`, filas
//   'errores' de envios_correo) para que sobreviva a los reinicios: si el
//   proceso se cae una y otra vez, cada arranque empezaba de cero y gastaba el
//   cupo de Resend de los clientes (Case, M1). Si la base no contesta en 2 s
//   (puede ser justo el error), se usa el contador en memoria: el aviso tiene
//   que salir igual. Esas filas no cuentan en el total de los demás correos
//   (90 = los 100 de Resend menos estos 10; services/cupoCorreos.js).
// - Si el que falla es el propio aviso, no se vuelve a avisar (sería un bucle).
//
// Lo que espera la ventana vive en memoria: ante un error que tira el proceso
// o un deploy (SIGTERM), server.js llama a vaciar() antes de salir.
import { hoyEnParaguay } from '../utils/cuotas.js'
import { nombreEntorno } from '../utils/entorno.js'

export const VENTANA_MS = 30 * 60 * 1000
const VENTANA_MAXIMA_MS = 4 * 60 * 60 * 1000
export const TOPE_DIARIO = 10
export const TIPO = 'errores'
const LARGO_MAXIMO = 500 // de cada descripción
const LARGO_CONTEXTO = 120
const MAXIMO_CONTEXTOS = 30 // por correo; el resto se cuenta
const ESPERA_BASE_MS = 2000

const hora = new Intl.DateTimeFormat('es-PY', {
    timeZone: 'America/Asuncion', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

// La descripción del log, sin lo que pueda ser un dato: lo que va entre
// comillas ("Received type string ('ana@estu...')") y las direcciones.
export const paraCorreo = (descripcion) => String(descripcion)
    .replace(/(['"`«])[^'"`»]*(['"`»])/g, '$1…$2')
    .replace(/[^\s@()]+@[^\s@()]+/g, '<correo>')
    .slice(0, LARGO_MAXIMO)

// Cuánto se espera después del correo número n del día (n desde 1)
export const ventanaDespuesDe = (n) => Math.min(VENTANA_MS * 2 ** Math.max(0, n - 1), VENTANA_MAXIMA_MS)

export function armarTexto(lote, otros, esUltimo) {
    const lineas = [`Nubio (API de ${nombreEntorno()}) registró estos errores:`, '']
    for (const [contexto, e] of lote) {
        const veces = e.veces === 1 ? '1 vez' : `${e.veces} veces`
        const cuando = e.veces === 1 ? hora.format(e.primera) : `entre ${hora.format(e.primera)} y ${hora.format(e.ultima)}`
        lineas.push(`${contexto} (${veces}, ${cuando})`, `  ${e.descripcion}`)
        if (e.ultimaDescripcion !== e.descripcion) lineas.push(`  la última vez: ${e.ultimaDescripcion}`)
        lineas.push('')
    }
    if (otros > 0) lineas.push(`Y ${otros} errores de otros contextos (ver los logs).`, '')
    lineas.push('Horas de Paraguay. El detalle está en los logs de Render: buscá el contexto.')
    if (esUltimo) lineas.push('', `Es el aviso ${TOPE_DIARIO} de hoy, el último: lo que siga queda solo en los logs.`)
    return lineas.join('\n')
}

// `enviar` es enviarCorreo (services/correo.js); `reservar(tope)` toma un
// lugar de hoy en la base y devuelve su número (1 a tope), o false si ya no
// queda (opcional: reservarCupoAvisoErrores de services/cupoCorreos.js).
// `ahora`, `programar`, `cancelar` y `dia` se reemplazan en los tests.
export function crearAvisoErrores({
    para, enviar, reservar = null,
    ahora = Date.now, programar = setTimeout, cancelar = clearTimeout, dia = hoyEnParaguay, esperaBaseMs = ESPERA_BASE_MS,
}) {
    let pendientes = new Map() // contexto -> { veces, primera, ultima, descripcion, ultimaDescripcion }
    let otros = 0
    let proximoPermitido = -Infinity
    let temporizador = null
    let diaActual = null
    let enviadosHoy = 0

    // Lo llama registrarError (utils/log.js). Síncrono y sin tirar nunca.
    function anotar(contextoCrudo, descripcionCruda) {
        const contexto = String(contextoCrudo).slice(0, LARGO_CONTEXTO)
        if (contexto === `Correo (${TIPO})`) return
        const descripcion = paraCorreo(descripcionCruda)
        const t = ahora()
        const e = pendientes.get(contexto)
        if (e) {
            e.veces += 1
            e.ultima = t
            e.ultimaDescripcion = descripcion
        } else if (pendientes.size < MAXIMO_CONTEXTOS) {
            pendientes.set(contexto, { veces: 1, primera: t, ultima: t, descripcion, ultimaDescripcion: descripcion })
        } else {
            otros += 1
        }
        if (temporizador) return
        temporizador = programar(() => { temporizador = null; vaciar() }, Math.max(0, proximoPermitido - t))
        temporizador.unref?.() // no mantiene vivo el proceso
    }

    // Qué número de correo del día sería este (1 a TOPE_DIARIO), o null si ya
    // no queda lugar. Primero la base (sobrevive a los reinicios); si no
    // contesta a tiempo, el contador en memoria.
    async function numeroDelDia() {
        const enMemoria = enviadosHoy + 1
        if (enMemoria > TOPE_DIARIO) return null
        if (!reservar) return enMemoria
        const sinBase = new Promise((resolver) => {
            const t = setTimeout(() => resolver('sin_base'), esperaBaseMs)
            t.unref?.()
        })
        const r = await Promise.race([reservar(TOPE_DIARIO).catch(() => 'sin_base'), sinBase])
        if (r === 'sin_base') return enMemoria
        return r === false ? null : Math.max(r, enMemoria)
    }

    // Manda lo pendiente YA (sin esperar la ventana), si queda tope hoy.
    async function vaciar() {
        if (temporizador) { cancelar(temporizador); temporizador = null }
        if (pendientes.size === 0 && otros === 0) return
        const lote = pendientes
        const sinContexto = otros
        pendientes = new Map()
        otros = 0
        const hoy = dia(new Date(ahora()))
        if (hoy !== diaActual) { diaActual = hoy; enviadosHoy = 0 }
        const numero = await numeroDelDia()
        if (numero === null) return
        enviadosHoy = numero
        proximoPermitido = ahora() + ventanaDespuesDe(enviadosHoy)
        const total = [...lote.values()].reduce((s, e) => s + e.veces, 0) + sinContexto
        // enviarCorreo nunca tira: si falla, lo registra como "Correo (errores)"
        await enviar({
            para,
            asunto: `Nubio: ${total === 1 ? '1 error' : `${total} errores`} en ${nombreEntorno()}`,
            texto: armarTexto(lote, sinContexto, enviadosHoy === TOPE_DIARIO),
            tipo: TIPO,
        })
    }

    return { anotar, vaciar }
}
