// Prepara la base del entorno de prueba (diciembre de 2026). Paso a paso
// completo en docs/entorno-de-prueba.md del frontend.
//
// La base de prueba es una rama de Neon "solo esquema" (Schema only): la
// misma estructura que producción y NINGUNA fila. Este script no lee nada de
// producción y no necesita sus contraseñas: los boletines salen de
// data/boletines (datos públicos de DINAPI, en el repo) y las marcas son
// inventadas.
//
// Uso, con DATABASE_URL apuntando a la base de PRUEBA (como al importar un
// boletín en producción, sin tocar el .env):
//   npm run preparar-prueba -- --iniciar
//        la primera vez: comprueba que la base esté vacía y le pone la marca
//        de prueba (tabla entorno_prueba). Sin la marca, la API de prueba no
//        arranca y este script no hace nada más.
//   npm run preparar-prueba
//        carga los boletines de data/boletines que falten (con el importador
//        de siempre: se puede repetir, no duplica nada)
//   npm run preparar-prueba -- --marcas=marcas-de-prueba.csv [--cantidad=300]
//        arma un CSV de marcas inventadas (denominaciones y clases de los
//        boletines cargados, titulares inventados) para importarlo desde la
//        app de prueba con "Importar". No toca la base.
//
// Las cuentas no las crea este script: se dan de alta desde el panel de
// prueba, así cada prueba recorre el camino real (alta, correo, activación).
import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crearDb } from '../db.js'
import { esBaseDePrueba, TABLA_MARCA_PRUEBA } from '../utils/entorno.js'

const CARPETA_BOLETINES = 'data/boletines'
// Si alguna de estas tiene una fila, la base no es una rama "solo esquema"
// recién creada: puede ser producción. No se marca.
const TABLAS_QUE_DEBEN_ESTAR_VACIAS = ['users', 'login', 'cuentas', 'marcas', 'alertas', 'operadores', 'boletin_marcas', 'pagos_cuenta']

function opciones() {
    const valores = { iniciar: false, marcas: null, cantidad: 300 }
    for (const arg of process.argv.slice(2)) {
        const [nombre, valor] = arg.replace(/^--/, '').split('=')
        if (nombre === 'iniciar' && valor === undefined) valores.iniciar = true
        else if (nombre === 'marcas' && valor) valores.marcas = valor
        else if (nombre === 'cantidad' && /^\d+$/.test(valor ?? '') && Number(valor) >= 1 && Number(valor) <= 5000) valores.cantidad = Number(valor)
        else throw new Error(`Opción desconocida o inválida: ${arg}`)
    }
    return valores
}

// El host, para decir contra qué base se está trabajando (sin la contraseña)
function hostDe(url) {
    try {
        return new URL(url).hostname
    } catch {
        return 'desconocido'
    }
}

async function iniciar(db) {
    if (await esBaseDePrueba(db)) {
        console.log('La base ya tiene la marca de prueba.')
        return
    }
    for (const tabla of TABLAS_QUE_DEBEN_ESTAR_VACIAS) {
        const fila = await db(tabla).first(db.raw('1'))
        if (fila) {
            throw new Error(`La tabla ${tabla} tiene datos: esta base no es una rama "solo esquema" recién creada (¿es producción?). No se marca.`)
        }
    }
    await db.schema.createTable(TABLA_MARCA_PRUEBA, (t) => {
        t.timestamp('creado_at', { useTz: true }).notNullable().defaultTo(db.fn.now())
    })
    await db(TABLA_MARCA_PRUEBA).insert({})
    console.log('Listo: la base quedó marcada como de prueba.')
}

// Cada boletín con el importador de siempre, en otro proceso (con la misma
// DATABASE_URL). Solo se muestra el resumen de cada uno.
function cargarBoletines() {
    const archivos = readdirSync(CARPETA_BOLETINES).filter((f) => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort()
    console.log(`Boletines en ${CARPETA_BOLETINES}: ${archivos.length}`)
    let nuevas = 0
    for (const [i, archivo] of archivos.entries()) {
        const r = spawnSync(process.execPath, ['scripts/importar-boletin.js', join(CARPETA_BOLETINES, archivo)], {
            encoding: 'utf8',
            // El importador comprueba que la base sea la del entorno (utils/entorno.js)
            env: { ...process.env, ENTORNO: 'prueba' },
        })
        if (r.status !== 0) {
            console.error(r.stdout, r.stderr)
            throw new Error(`Falló la importación de ${archivo}.`)
        }
        const insertadas = Number(/Insertadas:\s+(\d+)/.exec(r.stdout)?.[1] ?? 0)
        nuevas += insertadas
        console.log(`  ${i + 1}/${archivos.length} ${archivo}: ${insertadas} nuevas`)
    }
    console.log(`Boletines cargados: ${nuevas} publicaciones nuevas.`)
}

// Generador al azar con semilla: el mismo CSV cada vez que se arma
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

const TITULARES = ['Cliente de Prueba S.A.', 'Ejemplo Comercial S.R.L.', 'Juan Inventado', 'María Ficticia', 'Laboratorios Demo S.A.', 'Alimentos de Muestra S.A.']
const ESTADOS = ['Concedida', 'En Examen de Fondo', 'Publicada', 'Concedida', 'Renovada']

const fecha = (d) => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`
const sumarAnios = (d, n) => new Date(Date.UTC(d.getUTCFullYear() + n, d.getUTCMonth(), d.getUTCDate()))

// Una variante de la denominación (cambia una vocal), para que el motor
// encuentre parecidas y no solo iguales
function variante(texto, azar) {
    const vocales = [...texto].map((c, i) => ('AEIOU'.includes(c) ? i : -1)).filter((i) => i >= 0)
    if (vocales.length === 0) return `${texto} PLUS`
    const i = vocales[Math.floor(azar() * vocales.length)]
    const otra = 'AEIOU'.replace(texto[i], '')[Math.floor(azar() * 4)]
    return texto.slice(0, i) + otra + texto.slice(i + 1)
}

async function armarCsvDeMarcas(db, ruta, cantidad) {
    const fuente = await db('boletin_marcas')
        .select('clase_niza', 'denominacion', 'signo')
        .whereNotNull('denominacion')
        // El CSV va separado por ";" y sin comillas: se dejan afuera las que
        // tienen esos caracteres
        .whereRaw("denominacion !~ '[;\"\\r\\n]'")
    if (fuente.length === 0) throw new Error('No hay boletines cargados: corré primero "npm run preparar-prueba".')
    const azar = aleatorio(20261210)
    const hoy = new Date()
    const filas = Array.from({ length: cantidad }, (_, n) => {
        const p = fuente[Math.floor(azar() * fuente.length)]
        // Entre 13 meses y 12 años atrás: el registro (un año después) nunca
        // queda en el futuro
        const solicitud = new Date(hoy.getTime() - (400 + Math.floor(azar() * 11 * 365)) * 86_400_000)
        const estado = ESTADOS[Math.floor(azar() * ESTADOS.length)]
        // Con registro (y algunas ya vencidas) si está concedida o renovada
        const conRegistro = estado === 'Concedida' || estado === 'Renovada'
        const registro = sumarAnios(solicitud, 1)
        return [
            fecha(solicitud),
            // Expediente propio (9 + número): nunca coincide con uno del
            // boletín (eso descartaría el par antes de compararlo)
            `9${String(n + 1).padStart(8, '0')}`,
            p.clase_niza,
            azar() < 0.5 ? p.denominacion : variante(p.denominacion, azar),
            p.signo ?? '',
            TITULARES[Math.floor(azar() * TITULARES.length)],
            'PY',
            estado,
            conRegistro ? String(400000 + n) : '',
            conRegistro ? fecha(registro) : '',
            conRegistro ? fecha(sumarAnios(registro, 10)) : '',
        ].join(';')
    })
    const encabezado = 'Fecha de solicitud;Expediente;Clase Niza;Denominación;Signo;Titular;País;Estado;Número de registro;Fecha de registro;Fecha de vencimiento'
    writeFileSync(ruta, `﻿${[encabezado, ...filas].join('\r\n')}\r\n`, 'utf8')
    console.log(`Listo: ${cantidad} marcas inventadas en ${ruta}. Importalo desde la app de prueba (Mis marcas → Importar).`)
}

async function main() {
    const op = opciones()
    console.log(`Base: ${hostDe(process.env.DATABASE_URL)}`)
    const db = crearDb()
    try {
        if (op.iniciar) return await iniciar(db)
        if (!(await esBaseDePrueba(db))) {
            throw new Error(`Esta base no tiene la marca de prueba (tabla ${TABLA_MARCA_PRUEBA}): no se toca. Si es la rama de prueba recién creada, corré antes --iniciar.`)
        }
        if (op.marcas) return await armarCsvDeMarcas(db, op.marcas, op.cantidad)
        cargarBoletines()
    } finally {
        await db.destroy()
    }
}

main().catch((err) => {
    console.error(err.message)
    process.exit(1)
})
