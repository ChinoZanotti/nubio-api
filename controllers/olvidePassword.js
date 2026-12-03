// "Olvidé mi contraseña" (diciembre de 2026): POST /olvide-password { email }.
// Pública, desde el login de la app.
//
// La respuesta es SIEMPRE la misma y sale ANTES de buscar nada: así nadie
// puede averiguar qué correos tienen cuenta, ni por el texto ni por cuánto
// tarda en responder. Después, en segundo plano (services/linksPorCorreo.js):
// - si el correo es de un usuario de una cuenta ACTIVA que ya creó su
//   contraseña: le manda un link para restablecerla (1 h, un solo uso);
// - si nunca creó su contraseña: le manda un link de activación nuevo (72 h);
// - si no existe o la cuenta está suspendida: nada (queda el evento en el log);
// - como mucho un link cada 15 minutos y 5 por día por persona, y dentro del
//   cupo diario de correos (Case, M2 y M3).
// El link va SOLO al correo: nunca en la respuesta.
// Límites de pedidos (middleware/rateLimit.js): por IP y por correo.
// Como mucho 5 pedidos procesándose a la vez y 100 esperando (Case, M4): si se
// llena, el pedido se descarta (evento olvido_descartado); la respuesta no cambia.
import { normalizarEmail, validarEmail } from '../utils/authValidation.js'
import { registrarError } from '../utils/log.js'
import { registrarEvento } from '../utils/eventos.js'
import { registrarAuditoria, ORIGEN } from '../services/auditoria.js'
import { mandarLinkDeAcceso } from '../services/linksPorCorreo.js'

export const RESPUESTA_OLVIDO = {
    ok: true,
    mensaje: 'Si hay una cuenta con ese correo, te mandamos un link para elegir una contraseña nueva.',
}

const EN_CURSO_MAXIMO = 5
const EN_ESPERA_MAXIMO = 100
let enCurso = 0
const enEspera = []

function encolar(trabajo) {
    if (enCurso < EN_CURSO_MAXIMO) return correr(trabajo)
    if (enEspera.length >= EN_ESPERA_MAXIMO) return false
    enEspera.push(trabajo)
    return true
}
function correr(trabajo) {
    enCurso++
    trabajo().catch((err) => registrarError('POST /olvide-password', err)).finally(() => {
        enCurso--
        const siguiente = enEspera.shift()
        if (siguiente) correr(siguiente)
    })
    return true
}

export function handleOlvidePassword(req, res, db) {
    const email = normalizarEmail(req.body?.email)
    const error = validarEmail(email)
    if (error) return res.status(400).json({ error, errores: { email: error } })
    res.json(RESPUESTA_OLVIDO)
    // Después de responder
    const ip = req.ip
    setImmediate(() => {
        if (!encolar(() => procesarOlvido(db, email, ip))) registrarEvento('olvido_descartado', { email, ip })
    })
}

export async function procesarOlvido(db, email, ip) {
    const usuario = await db('users').where({ email }).first('id', 'cuenta_id')
    if (!usuario) {
        registrarEvento('restablecer_sin_cuenta', { email, ip })
        return
    }
    const r = await mandarLinkDeAcceso(db, usuario.id, { pedidoPor: 'cliente' })
    if (r.estado !== 'enviado') registrarEvento(`restablecer_${r.estado}`, { email, ip })
    if (r.estado === 'enviado' || r.estado === 'fallo') {
        await registrarAuditoria(db, { origen: ORIGEN.app, accion: 'restablecer_pedido', cuentaId: usuario.cuenta_id, ip, detalle: { tipo: r.tipo, enviado: r.estado === 'enviado' } })
    }
}
