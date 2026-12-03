// Los correos que manda Nubio (services/correo.js): asunto, texto y HTML.
//
// - Siempre las dos versiones: texto plano (lo leen todos los programas y los
//   lectores de pantalla) y HTML simple, con estilos en línea (los programas
//   de correo ignoran las hojas de estilo) y SIN imágenes ni nada externo: una
//   imagen remota avisa cuándo se abrió el correo, y muchos programas las
//   bloquean igual.
// - Todo lo que viene de datos (nombres, links) pasa por `escapar` en el HTML:
//   un nombre con "<" no puede meter código en el correo.
// - Revisión de Molly: el botón es una tabla (en Outlook de escritorio un <a>
//   con padding queda como un link chico), hay un texto de vista previa (lo
//   primero que se lee en el celular), letra de 16 px, la hora dice "(hora de
//   Paraguay)", y una frase fija contra el phishing. Los colores son los del
//   sistema de diseño (src/index.css del frontend): azul de marca #0F75BC,
//   texto #171717, texto secundario #5B6475, borde #E4E7EC, fondo #F5F7FA.
// - Voseo, sentence case, como la app. Las respuestas a avisos@ no se leen: el
//   pie lo dice y ofrece el WhatsApp de soporte (el mismo número que
//   nubio/src/config/soporte.js: si cambia, en los dos).

export const SOPORTE_WHATSAPP = 'https://wa.me/595976307824'

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapar = (texto) => String(texto ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c])

// "el 03/12/2026 a las 14:30 (hora de Paraguay)"
function cuando(fecha) {
    const opciones = { timeZone: 'America/Asuncion' }
    const dia = new Date(fecha).toLocaleDateString('es-PY', { ...opciones, day: '2-digit', month: '2-digit', year: 'numeric' })
    const hora = new Date(fecha).toLocaleTimeString('es-PY', { ...opciones, hour: '2-digit', minute: '2-digit', hour12: false })
    return `el ${dia} a las ${hora} (hora de Paraguay)`
}
// 'aaaa-mm-dd' → 'dd/mm/aaaa' (fechas sin hora, sin pasar por Date)
const fecha = (iso) => String(iso).split('-').reverse().join('/')
const saludo = (nombre) => (nombre ? `Hola, ${nombre}:` : 'Hola:')

const ANTI_PHISHING = 'Nubio nunca te pide tu contraseña por correo ni por WhatsApp: solo la escribís en app.nubio.com.py.'
const PIE_TEXTO = `${ANTI_PHISHING}\nEste correo lo mandó Nubio automáticamente: las respuestas no se leen. Si tenés dudas, escribinos por WhatsApp: ${SOPORTE_WHATSAPP}`

// El HTML: un bloque centrado con el texto y, si hay, un botón con el link.
// El link se escribe también como texto, por si el botón no se ve.
function armarHtml({ titulo, vistaPrevia, parrafos, boton, despues = [] }) {
    const p = (t) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;color:#171717">${t}</p>`
    const btn = boton ? `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0"><tr>
        <td bgcolor="#0F75BC" style="border-radius:8px;padding:12px 20px">
          <a href="${escapar(boton.link)}" style="color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;font-family:Arial,Helvetica,sans-serif">${escapar(boton.texto)}</a>
        </td>
      </tr></table>
      <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#5B6475">Si el botón no funciona, copiá este link en el navegador:<br><span style="word-break:break-all">${escapar(boton.link)}</span></p>` : ''
    return `<!DOCTYPE html>
<html lang="es-PY"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapar(titulo)}</title></head>
<body style="margin:0;padding:0;background:#F5F7FA;font-family:Arial,Helvetica,sans-serif">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapar(vistaPrevia)}</div>
  <div style="max-width:520px;margin:0 auto;padding:32px 20px">
    <p style="margin:0 0 24px;font-size:20px;font-weight:600;color:#0F75BC">Nubio</p>
    <div style="background:#ffffff;border:1px solid #E4E7EC;border-radius:12px;padding:24px">
      ${parrafos.map(p).join('\n      ')}${btn}
      ${despues.map(p).join('\n      ')}
    </div>
    <p style="margin:24px 0 8px;font-size:14px;line-height:1.5;color:#5B6475">${escapar(ANTI_PHISHING)}</p>
    <p style="margin:0;font-size:14px;line-height:1.5;color:#5B6475">Este correo lo mandó Nubio automáticamente: las respuestas no se leen. Si tenés dudas, <a href="${SOPORTE_WHATSAPP}" style="color:#0F75BC">escribinos por WhatsApp</a>.</p>
  </div>
</body></html>`
}

// Restablecer la contraseña. `pedidoPor`: 'cliente' (desde el inicio de
// sesión) o 'equipo' (lo mandó el equipo desde el panel, porque el cliente
// pidió ayuda): el correo no puede decir "pediste" a quien no lo pidió en la
// pantalla, ni "ignoralo" a quien acaba de pedir ayuda (Molly).
export function correoRestablecer({ nombre, link, vence, pedidoPor = 'cliente' }) {
    const asunto = 'Restablecé tu contraseña de Nubio'
    const delEquipo = pedidoPor === 'equipo'
    const intro = delEquipo
        ? 'El equipo de Nubio te manda, a pedido tuyo, un link para elegir una contraseña nueva.'
        : 'Pediste restablecer tu contraseña de Nubio. Con este link elegís una nueva.'
    const vigencia = `Sirve una sola vez y vence ${cuando(vence)}, en 1 hora. Al usarlo se cierran las sesiones abiertas en todos lados.`
    const siNo = delEquipo
        ? `Si no lo pediste, no uses el link y escribinos por WhatsApp: ${SOPORTE_WHATSAPP}`
        : 'Si no lo pediste vos, ignorá este correo: tu contraseña sigue igual.'
    const texto = [saludo(nombre), '', intro, link, '', vigencia, '', siNo, '', PIE_TEXTO].join('\n')
    const html = armarHtml({
        titulo: asunto,
        vistaPrevia: 'Elegí una contraseña nueva. El link vence en 1 hora.',
        parrafos: [escapar(saludo(nombre)), escapar(intro)],
        boton: { texto: 'Elegir una contraseña nueva', link },
        despues: [
            escapar(vigencia),
            delEquipo
                ? `<strong>Si no lo pediste, no uses el link y <a href="${SOPORTE_WHATSAPP}" style="color:#0F75BC">escribinos por WhatsApp</a>.</strong>`
                : '<strong>Si no lo pediste vos, ignorá este correo:</strong> tu contraseña sigue igual.',
        ],
    })
    return { asunto, texto, html }
}

// Aviso después de un cambio de contraseña: si no fue la persona, se entera.
// `como`: 'link' (restablecer) o 'mi_cuenta' (desde Mi cuenta).
export function correoPasswordCambiada({ nombre, cuando: momento, como = 'link' }) {
    const asunto = 'Tu contraseña de Nubio cambió'
    const linea = `La contraseña de tu cuenta de Nubio se cambió ${cuando(momento)}, ${como === 'mi_cuenta' ? 'desde Mi cuenta' : 'con un link de restablecimiento'}. Se cerraron las demás sesiones abiertas.`
    const texto = [saludo(nombre), '', linea, '', 'Si fuiste vos, no tenés que hacer nada.', `Si NO fuiste vos, escribinos enseguida por WhatsApp: ${SOPORTE_WHATSAPP}`, '', PIE_TEXTO].join('\n')
    const html = armarHtml({
        titulo: asunto,
        vistaPrevia: 'Si fuiste vos, no tenés que hacer nada.',
        parrafos: [escapar(saludo(nombre)), escapar(linea), 'Si fuiste vos, no tenés que hacer nada.',
            `<strong>Si NO fuiste vos, <a href="${SOPORTE_WHATSAPP}" style="color:#0F75BC">escribinos enseguida por WhatsApp</a>.</strong>`],
    })
    return { asunto, texto, html }
}

// El link para crear la contraseña, al dar de alta la cuenta
export function correoActivacion({ nombre, link, vence }) {
    const asunto = 'Tu cuenta de Nubio está lista'
    const intro = 'Ya tenés tu cuenta de Nubio, el sistema de vigilancia de marcas. Para entrar, elegí tu contraseña con este link.'
    const vigencia = `Sirve una sola vez y vence ${cuando(vence)}. Después entrás con tu correo y esa contraseña.`
    const texto = [saludo(nombre), '', intro, link, '', vigencia, '', 'Si no esperabas este correo, ignoralo.', '', PIE_TEXTO].join('\n')
    const html = armarHtml({
        titulo: asunto,
        vistaPrevia: 'Elegí tu contraseña para entrar a Nubio.',
        parrafos: [escapar(saludo(nombre)), escapar(intro)],
        boton: { texto: 'Elegir mi contraseña', link },
        despues: [escapar(vigencia), 'Si no esperabas este correo, ignoralo.'],
    })
    return { asunto, texto, html }
}

// Aviso de cuota: por vencer o vencida. Sin montos ni datos de cobranza (como
// la franja de la app): no hay a quién pagarle desde el sistema.
export function correoCuota({ nombre, estado, pagadoHasta, dias }) {
    const vencida = estado === 'vencida'
    const asunto = vencida ? 'Tu suscripción a Nubio venció' : 'Tu suscripción a Nubio vence pronto'
    const enCuanto = dias === 0 ? 'hoy' : dias === 1 ? 'mañana' : `en ${dias} días`
    const linea = vencida
        ? `Tu suscripción a Nubio venció el ${fecha(pagadoHasta)}. Podés seguir usando Nubio con normalidad mientras se regulariza.`
        : `Tu suscripción a Nubio vence ${enCuanto}, el ${fecha(pagadoHasta)}.`
    const siYa = vencida ? 'Si ya pagaste, puede que todavía no lo hayamos registrado.' : 'Si ya pagaste, no hace falta que hagas nada.'
    const texto = [saludo(nombre), '', linea, siYa, `Si tenés dudas, escribinos por WhatsApp: ${SOPORTE_WHATSAPP}`, '', PIE_TEXTO].join('\n')
    const html = armarHtml({
        titulo: asunto,
        vistaPrevia: linea,
        parrafos: [escapar(saludo(nombre)), escapar(linea), escapar(siYa),
            `Si tenés dudas, <a href="${SOPORTE_WHATSAPP}" style="color:#0F75BC">escribinos por WhatsApp</a>.`],
    })
    return { asunto, texto, html }
}
