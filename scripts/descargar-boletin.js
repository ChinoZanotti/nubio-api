// Baja de la API de DINAPI el boletín diario de marcas y lo escribe en
// data/boletines/aaaa-mm-dd.csv, con el mismo formato del CSV que se baja a
// mano (lo lee importar-boletin.js sin cambios). No toca la base.
//
// Uso:
//   npm run descargar-boletin -- 2026-12-04              un día
//   npm run descargar-boletin -- 2026-12-01 2026-12-04   un rango (solo días hábiles)
//   npm run descargar-boletin -- 2026-12-04 --carpeta=otra/carpeta
//
// Si el CSV del día ya existe (por ejemplo, bajado a mano) NO lo pisa: lo
// compara con lo que devolvió la API y dice si es igual o en qué difiere.
// Sale con código 1 si algún día falló o tuvo diferencias.
import { access, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as esperar } from 'node:timers/promises'
import { bajarBoletin, compararConCsv, esFechaValida, procesarRespuesta, textoCsv } from '../utils/boletinDinapi.js'
import { esDiaHabil } from '../utils/plazos.js'

// Entre un pedido y el siguiente: no cargarle el servidor a DINAPI.
const PAUSA_MS = 2000
const MAX_DIAS = 31

async function existe(ruta) {
    try {
        await access(ruta)
        return true
    } catch {
        return false
    }
}

function diasHabiles(desde, hasta) {
    const dias = []
    const fecha = new Date(`${desde}T00:00:00Z`)
    for (;;) {
        const texto = fecha.toISOString().slice(0, 10)
        if (texto > hasta) return dias
        if (esDiaHabil(texto)) dias.push(texto)
        fecha.setUTCDate(fecha.getUTCDate() + 1)
    }
}

// Devuelve true si el día salió bien (escrito, igual o sin publicar todavía).
async function procesarDia(fecha, carpeta) {
    let json
    try {
        json = await bajarBoletin(fecha)
    } catch (err) {
        console.log(`${fecha}: ERROR, ${err.message}`)
        return false
    }

    const { filas, error } = procesarRespuesta(json, fecha)
    if (error) {
        console.log(`${fecha}: ERROR, ¿cambió el formato de DINAPI? ${error}`)
        return false
    }
    if (filas.length === 0) {
        console.log(`${fecha}: sin datos (DINAPI todavía no lo publicó, o ese día no hubo boletín)`)
        return true
    }

    const destino = path.join(carpeta, `${fecha}.csv`)
    if (await existe(destino)) {
        const diferencias = compararConCsv(filas, await readFile(destino, 'utf8'))
        if (diferencias.length === 0) {
            console.log(`${fecha}: igual al CSV que ya estaba (${filas.length} filas), no se tocó`)
            return true
        }
        console.log(`${fecha}: DIFERENTE del CSV que ya estaba (no se tocó). ${diferencias.length} diferencias:`)
        diferencias.slice(0, 20).forEach((d) => console.log(`  - ${d}`))
        if (diferencias.length > 20) console.log(`  … y ${diferencias.length - 20} más`)
        return false
    }

    try {
        // 'wx': falla si el archivo apareció mientras tanto, en vez de pisarlo.
        await writeFile(destino, textoCsv(filas), { encoding: 'utf8', flag: 'wx' })
    } catch (err) {
        // Un día que no se pudo escribir no corta el resto del rango (Case, B4).
        console.log(`${fecha}: ERROR, no se pudo escribir ${destino} (${err.code ?? err.message})`)
        return false
    }
    console.log(`${fecha}: ${filas.length} filas → ${destino}`)
    return true
}

async function main() {
    const opciones = process.argv.slice(2)
    const carpeta = opciones.find((o) => o.startsWith('--carpeta='))?.slice('--carpeta='.length) ?? 'data/boletines'
    const fechas = opciones.filter((o) => !o.startsWith('--'))
    const [desde, hasta = desde] = fechas

    if (!desde || fechas.length > 2 || !esFechaValida(desde) || !esFechaValida(hasta) || hasta < desde) {
        console.error('Uso: npm run descargar-boletin -- <aaaa-mm-dd> [hasta aaaa-mm-dd] [--carpeta=ruta]')
        process.exit(1)
    }
    const dias = diasHabiles(desde, hasta)
    if (dias.length === 0) {
        console.error('En ese rango no hay días hábiles.')
        process.exit(1)
    }
    if (dias.length > MAX_DIAS) {
        console.error(`Son ${dias.length} días hábiles: como mucho ${MAX_DIAS} por vez.`)
        process.exit(1)
    }

    let todoBien = true
    for (const [i, fecha] of dias.entries()) {
        if (i > 0) await esperar(PAUSA_MS)
        todoBien = (await procesarDia(fecha, carpeta)) && todoBien
    }
    // exitCode y no process.exit(): en Windows, salir de golpe mientras se
    // cierran las conexiones de fetch hace fallar a Node ("Assertion failed").
    process.exitCode = todoBien ? 0 : 1
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
