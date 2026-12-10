// Errores del navegador (diciembre de 2026): lo que se rompe en la pantalla
// de la app o del panel llega acá y sigue por registrarError, como un error
// del servidor (al log y, con sesión, al aviso por correo:
// services/avisoErrores.js).
//
// Qué se acepta (todo lo demás del cuerpo se ignora):
//   pantalla  un nombre corto ('alertas', '/login', 'cuentas'), NUNCA la URL
//             entera: el link de activación lleva el token en la URL
//   mensaje   el mensaje del error, limpio y DESPUÉS cortado (el navegador
//             manda hasta 1000 caracteres: si cortara él, una comilla que no
//             cierra dejaría pasar el dato). Sin textos entre comillas, ni
//             una comilla que no cierra, ni direcciones de correo, ni URL
//             (salvo react.dev/errors, que explica los errores de React): un
//             correo de Nubio no puede llevar un link que eligió un cliente
//             (Case, B1 y B2)
//   tipo      'pantalla' (React no pudo dibujarla), 'error' o 'promesa'
//   version   el commit del build (7 letras): dice si era una pestaña vieja
// Sin stack: el código del navegador está minificado y sin source maps, no
// sirve para ubicar nada, y es más texto que podría traer datos.
//
// De qué app viene lo dice la RUTA (cada una tiene su CORS), no el cuerpo.
//
// Abuso: la ruta es pública (sin sesión no se ve el error del login), con
// limitadorErroresNavegador por IP. Pero solo pasa al CORREO si trae un token
// válido de esa app (firma y vencimiento, sin ir a la base): sin eso,
// cualquiera podría gastar los 10 avisos del día con errores inventados y
// tapar los reales. Sin sesión, va solo al log. Un token revocado pero sin
// vencer todavía (cambio de contraseña) puede avisar: riesgo aceptado, porque
// la consulta a la base costaría más que el aviso de más.
//
// Con sesión, el log dice de qué cuenta (u operador) viene, por número:
// si alguien llena el correo con errores inventados, se sabe quién (Case, B3).
//
// El cuerpo se lee con un tope de 2 kb (parserErroresNavegador), no con el
// de 1 MB del resto de la API: server.js saltea el parser general para estas
// dos rutas (Case, B4).
//
// Responde siempre 204, haya pasado o no: al navegador no le sirve otra cosa
// y no hay nada que contarle a quien prueba.
import express from 'express'
import { registrarError } from '../utils/log.js'
import { paraCorreo } from '../services/avisoErrores.js'

const PANTALLA = /^\/$|^\/?[a-z0-9-]{1,40}(\/[a-z0-9-]{1,40})?$/
const VERSION = /^([0-9a-f]{7}|local)$/
const TIPOS = new Set(['pantalla', 'error', 'promesa'])
const LARGO_MENSAJE = 300
const URL = /\bhttps?:\/\/(?!react\.dev\/errors\/)\S+/gi
// Lo que deja paraCorreo de un par de comillas ('…'), y la primera comilla
// que queda sin par
const PAR_LIMPIO = /(['"`«])…(['"`»])/g
const COMILLA = /['"`«»]/

// Corta desde la primera comilla que no cierra (el par ya limpio no cuenta)
function sinComillaAbierta(texto) {
    const resto = texto.replace(PAR_LIMPIO, (par) => '\0'.repeat(par.length))
    const i = resto.search(COMILLA)
    return i === -1 ? texto : `${texto.slice(0, i + 1)}…`
}

export const RUTAS_ERRORES_NAVEGADOR = ['/errores-navegador', '/admin/errores-navegador']
export const parserErroresNavegador = express.json({ limit: '2kb' })

const texto = (v) => (typeof v === 'string' ? v : '')

export function leerReporte(cuerpo) {
    const c = cuerpo && typeof cuerpo === 'object' ? cuerpo : {}
    const pantalla = PANTALLA.test(texto(c.pantalla)) ? c.pantalla : 'otra'
    const tipo = TIPOS.has(c.tipo) ? c.tipo : 'error'
    const version = VERSION.test(texto(c.version)) ? c.version : 'desconocida'
    // Caracteres de control afuera (saltos de línea incluidos): el mensaje va
    // en una línea del log y del correo
    const limpio = texto(c.mensaje).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(URL, '<url>').trim()
    const mensaje = sinComillaAbierta(paraCorreo(limpio)).slice(0, LARGO_MENSAJE) || 'sin mensaje'
    return { pantalla, tipo, version, mensaje }
}

// app: 'app' | 'panel'. quien(req): 'cuenta 12' / 'operador 3' si trae un
// token válido de esa app, null si no
export function crearHandlerErroresNavegador({ app, quien }) {
    return function handleErrorNavegador(req, res) {
        const { pantalla, tipo, version, mensaje } = leerReporte(req.body)
        const sesion = quien(req)
        registrarError(
            `Navegador (${app}) ${pantalla}, ${tipo}`,
            new Error(`${mensaje} [versión ${version}, ${sesion ?? 'sin sesión'}]`),
            { avisar: Boolean(sesion) },
        )
        res.status(204).end()
    }
}

// Lee el token "Bearer" del pedido y lo pasa por `verificar` (de la app o
// del panel), que devuelve el texto con quién es, o null
export function sesionDelToken(verificar) {
    return (req) => {
        const [tipo, token] = (req.headers.authorization ?? '').split(' ')
        return tipo === 'Bearer' && token ? verificar(token) : null
    }
}
