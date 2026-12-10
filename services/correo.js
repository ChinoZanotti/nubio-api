// Envío de correos (diciembre de 2026), con Resend (https://resend.com), por su
// API HTTP y con el fetch de Node: sin la librería de Resend (una dependencia
// menos que mantener y auditar).
//
//   RESEND_API_KEY      la clave, con permiso solo de envío y solo para nubio.com.py
//   CORREO_REMITENTE    opcional; por defecto "Nubio <avisos@nubio.com.py>"
//
//   CORREO_CONSOLA=si   solo en tu PC: sin clave, el correo se escribe en la
//                       consola en vez de mandarse (para probar los flujos)
//
// Sin RESEND_API_KEY, el correo se escribe en la consola SOLO si se pidió
// (CORREO_CONSOLA=si, o corren los tests) y no es producción. En cualquier otro
// caso el envío falla y queda en el registro de errores: que falte una variable
// nunca puede terminar con links escritos en un log (Case, B6).
//
// Lo que NO va nunca a los logs: la dirección (va como código de cuenta, igual
// que en los eventos de seguridad), el asunto ni el contenido (llevan links con
// tokens). Solo el tipo de correo y el id que da Resend.
//
// En el entorno de prueba (ENTORNO=prueba, utils/entorno.js) solo sale a las
// direcciones de CORREOS_PERMITIDOS, con "[Prueba]" en el asunto; a las demás
// no se manda nada y se devuelve { ok: false, motivo: 'no_permitido' }, como
// cualquier envío que falló (el panel dice que lo mande por WhatsApp).
//
// Resend guarda el contenido de cada correo 30 días en su panel (en todos los
// planes): por eso los links que van por correo sirven una sola vez y vencen
// pronto. En el dominio están apagados el seguimiento de clics (reescribiría
// los links, con el token, por un servidor de Resend) y el de aperturas.
import { randomUUID } from 'node:crypto'
import { registrarEvento } from '../utils/eventos.js'
import { registrarError } from '../utils/log.js'
import { esPrueba, correoPermitido } from '../utils/entorno.js'

const API = 'https://api.resend.com/emails'
const REMITENTE = () => process.env.CORREO_REMITENTE || 'Nubio <avisos@nubio.com.py>'
const INTENTOS = 3
const ESPERA_MS = [0, 1000, 4000] // antes de cada intento
const TIEMPO_MAXIMO_MS = 10_000

export const correoConfigurado = () => Boolean(process.env.RESEND_API_KEY)
// En Render siempre está la variable RENDER: aunque faltara NODE_ENV, nunca se
// escriben los correos (con sus links) en los logs de producción
const esProduccion = () => process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER)
const dormir = (ms) => new Promise((r) => setTimeout(r, ms))

export const modoConsola = () => !esProduccion() && (process.env.CORREO_CONSOLA === 'si' || Boolean(process.env.NODE_TEST_CONTEXT))

// Para las pruebas: lo que se habría mandado, en modo consola. Con tope, para
// que un servidor de prueba que queda andando no crezca sin fin.
export const correosDePrueba = []
const TOPE_DE_PRUEBA = 200

// Manda un correo. `tipo` es para los logs ('restablecer', 'activacion'...).
// Devuelve { ok: true, id } o { ok: false, motivo }. Nunca tira: quien llama
// decide qué hacer si no salió (avisar, reintentar en otra corrida).
// Reintenta ante un error de red, un 429 (límite) o un 5xx de Resend, con la
// misma clave de idempotencia: si un intento llegó y solo se perdió la
// respuesta, Resend no lo manda dos veces.
export async function enviarCorreo({ para, asunto: asuntoPedido, texto, html, tipo }, { fetchImpl = fetch, esperas = ESPERA_MS } = {}) {
    let asunto = asuntoPedido
    if (esPrueba()) {
        if (!correoPermitido(para)) {
            registrarEvento('correo_no_permitido', { tipo, email: para })
            return { ok: false, motivo: 'no_permitido' }
        }
        asunto = `[Prueba] ${asunto}`
    }
    if (!correoConfigurado()) {
        if (!modoConsola()) {
            registrarError(`Correo (${tipo})`, new Error('Falta RESEND_API_KEY: no se mandó el correo.'))
            return { ok: false, motivo: 'sin_configurar' }
        }
        correosDePrueba.push({ para, asunto, texto, html, tipo })
        if (correosDePrueba.length > TOPE_DE_PRUEBA) correosDePrueba.shift()
        if (!process.env.NODE_TEST_CONTEXT) console.log(`\n[correo de prueba: ${tipo}] Para: ${para}\nAsunto: ${asunto}\n${texto}\n`)
        return { ok: true, id: 'prueba' }
    }

    const idempotencia = randomUUID()
    let ultimo = 'desconocido'
    for (let intento = 0; intento < INTENTOS; intento++) {
        if (esperas[intento]) await dormir(esperas[intento])
        try {
            const r = await fetchImpl(API, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                    'Content-Type': 'application/json',
                    'Idempotency-Key': idempotencia,
                },
                body: JSON.stringify({ from: REMITENTE(), to: [para], subject: asunto, text: texto, html }),
                signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS),
            })
            if (r.ok) {
                const { id } = await r.json().catch(() => ({}))
                registrarEvento('correo_enviado', { tipo, email: para, id })
                return { ok: true, id }
            }
            ultimo = `HTTP ${r.status}`
            // 4xx que no sea el límite: no tiene sentido reintentar (clave
            // inválida, dirección rechazada, dominio sin verificar)
            if (r.status !== 429 && r.status < 500) break
        } catch (err) {
            ultimo = err.name === 'TimeoutError' ? 'tiempo agotado' : 'sin conexión'
        }
    }
    registrarEvento('correo_fallido', { tipo, email: para, motivo: ultimo })
    registrarError(`Correo (${tipo})`, new Error(`No se pudo mandar: ${ultimo}`))
    return { ok: false, motivo: ultimo }
}

// "carlos@estudio.com" → "c***@estudio.com": para mostrarle al operador a
// dónde se mandó, sin la dirección entera
export const enmascararCorreo = (email) => String(email ?? '').replace(/^(.)[^@]*/, '$1***')
