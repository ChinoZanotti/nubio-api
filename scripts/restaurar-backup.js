// Restauración de prueba de un backup cifrado, en una base APARTE de esta PC
// (nubio_restore en localhost). Nunca toca producción. Para la prueba de cada
// mes (docs/backups.md, sección 6) y para mirar qué había en un backup.
//
//   npm run restaurar-backup                             el más nuevo de producción en BACKUP_DIR
//   npm run restaurar-backup -- --archivo=ruta.dump.age  uno en particular (por ejemplo, bajado de Google Drive)
//   npm run restaurar-backup -- --base=local             el más nuevo de la base local (para probar)
//   npm run restaurar-backup -- --conservar              no borra la base al terminar (para mirarla)
//
// Qué hace (revisión de Case, 28/11/2026):
// 1. Pide la clave privada por teclado, sin mostrarla. Solo vive en memoria:
//    se le pasa a age por la entrada estándar (age-keygen -y para comprobar que
//    sea la pareja de la pública de backup.env, y age -d -i - para descifrar).
//    Ni la clave, ni el backup descifrado, ni el SQL tocan el disco (Case, M2,
//    M3 y M4): age -d → pg_restore → filtro de las líneas de Neon → psql, todo
//    por tuberías.
// 2. Carga en nubio_restore con un rol SIN superusuario (nubio_restaurador,
//    dueño solo de esa base), con una contraseña nueva al azar en cada corrida
//    (Case, A2): age cifra pero no autentica quién cifró, y un backup armado con
//    la clave pública (que no es secreta) podría, como superusuario, ejecutar
//    programas en la PC (COPY ... PROGRAM, funciones en C). Como dueño de una
//    base sola no puede.
// 3. En una sola transacción y con ON_ERROR_STOP: o entra todo o nada. Revisa
//    el código de salida de age, pg_restore y psql: nunca dice "salió bien" si
//    algo falló (Case, A1). Y si el backup restauró sin cuentas o sin usuarios,
//    es un fallo.
// 4. Muestra cuántas filas hay y borra la base de prueba (salvo --conservar).
//
// El destino está armado desde cero (Case, M6): ninguna variable PG* de tu
// entorno se hereda, y la conexión es host=localhost, hostaddr=127.0.0.1.
// Exige pg_restore 17.6 o más nuevo (desde ahí, un comando de psql metido en
// el backup no se ejecuta). Lee de %USERPROFILE%\.nubio\backup.env (sin
// cargarlo en el entorno): BACKUP_DIR, BACKUP_AGE_DESTINATARIO, PG_BIN y
// AGE_BIN. RESTAURAR_PUERTO si el Postgres local no está en el 5432.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import dotenv from 'dotenv'
import { crearFiltroNeon, estaCifrado, leerNombre } from '../utils/archivosBackup.js'

const BASE_PRUEBA = 'nubio_restore'
const ROL = 'nubio_restaurador'
const fallar = (mensaje) => { console.error(mensaje); process.exit(1) }

// Cerrar la ventana o Ctrl+Break también terminan ordenadamente (Case, M3).
// Ya no hay nada sensible en disco; solo queda la base de prueba, que la
// próxima corrida reemplaza.
for (const senal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(senal, () => { console.error('\nCortado. Si quedó la base nubio_restore, la próxima corrida la reemplaza (o borrala a mano).'); process.exit(130) })
}

// Los argumentos: --archivo y --base solo con "=" y un valor (Case, B1)
const argumentos = process.argv.slice(2)
const arg = (nombre) => {
    const crudo = argumentos.find((a) => a === `--${nombre}` || a.startsWith(`--${nombre}=`))
    if (crudo === undefined) return undefined
    const valor = crudo.split('=').slice(1).join('=')
    if (!valor) fallar(`--${nombre} va con "=" y un valor, por ejemplo --${nombre}="C:\\ruta\\archivo.dump.age".`)
    return valor
}
const archivoPedido = arg('archivo')
const basePedida = arg('base')
const conservarBase = argumentos.includes('--conservar')

const archivoConfig = process.env.NUBIO_BACKUP_ENV ?? join(homedir(), '.nubio', 'backup.env')
// Sin cargarlo en el entorno: tiene la contraseña del rol de backup, que acá no hace falta
const config = existsSync(archivoConfig) ? dotenv.parse(readFileSync(archivoConfig)) : {}
const carpeta = resolve(config.BACKUP_DIR ?? join(homedir(), 'Backups', 'nubio'))
const publica = (config.BACKUP_AGE_DESTINATARIO ?? '').trim()
const bin = (carpetaBin, programa) => (carpetaBin ? join(carpetaBin, programa) : programa)
const age = bin(config.AGE_BIN, 'age')
const ageKeygen = bin(config.AGE_BIN, 'age-keygen')
const psql = bin(config.PG_BIN, 'psql')
const pgRestore = bin(config.PG_BIN, 'pg_restore')
if (!/^age1[0-9a-z]{58}$/.test(publica)) fallar(`Falta BACKUP_AGE_DESTINATARIO en ${archivoConfig}: hace falta para comprobar la clave.`)

// Qué backup. Por defecto, el más nuevo de producción: nunca uno de la base
// local, ni uno con fecha futura (Case, M1). Si hay de más de una base de Neon,
// hay que decir cuál con --base.
let archivo
if (archivoPedido) archivo = resolve(archivoPedido)
else {
    const ahora = Date.now()
    const todos = (existsSync(carpeta) ? readdirSync(carpeta) : []).map((f) => ({ f, l: leerNombre(f) })).filter((x) => x.l)
    const futuros = todos.filter((x) => x.l.fecha.getTime() > ahora + 60_000)
    if (futuros.length) console.error(`ATENCIÓN: hay ${futuros.length} backup(s) con fecha futura en ${carpeta}: se ignoran.`)
    const candidatos = todos.filter((x) => x.l.fecha.getTime() <= ahora + 60_000 && (basePedida ? x.l.base === basePedida : x.l.base !== 'local'))
    const bases = [...new Set(candidatos.map((x) => x.l.base))]
    if (!basePedida && bases.length > 1) fallar(`Hay backups de más de una base (${bases.join(', ')}): elegí con --base=...`)
    if (!candidatos.length) fallar(`No hay backups ${basePedida ? `de la base ${basePedida}` : 'de producción'} en ${carpeta}.`)
    archivo = join(carpeta, candidatos.sort((a, b) => b.l.fecha - a.l.fecha)[0].f)
}
if (!existsSync(archivo)) fallar(`No existe ${archivo}.`)
if (!estaCifrado(archivo)) fallar(`${archivo} no es un backup cifrado con age.`)

// La clave y la contraseña se leen sin mostrarlas. Sin una terminal de verdad
// (Git Bash, una redirección) se verían en pantalla: se corta (Case, M5).
const conTeclado = process.stdin.isTTY
if (!conTeclado && process.env.NUBIO_PRUEBAS !== '1') fallar('Corrélo en PowerShell o Windows Terminal: acá la clave se vería en pantalla.')
let lineasDeEntrada = null // solo para las pruebas (NUBIO_PRUEBAS=1, sin teclado)
function leerOculto(pregunta) {
    process.stdout.write(pregunta)
    if (!conTeclado) {
        lineasDeEntrada ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]()
        return lineasDeEntrada.next().then(({ value }) => { process.stdout.write('\n'); return (value ?? '').trim() })
    }
    return new Promise((res) => {
        let texto = ''
        process.stdin.setRawMode(true)
        process.stdin.resume()
        process.stdin.setEncoding('utf8')
        const alTipear = (datos) => {
            for (const c of datos) {
                if (c === '\r' || c === '\n') {
                    process.stdin.setRawMode(false)
                    process.stdin.pause()
                    process.stdin.off('data', alTipear)
                    process.stdout.write('\n')
                    return res(texto.trim())
                }
                if (c === '\u0003') process.exit(130) // Ctrl+C
                if (c === '\u0008' || c === '\u007f') texto = texto.slice(0, -1)
                else texto += c
            }
        }
        process.stdin.on('data', alTipear)
    })
}

// El entorno de los programas, de cero: nada de PG* heredado (Case, M6).
// PGSERVICEFILE a un archivo que no existe: un pg_service.conf no puede
// redirigir la conexión. La contraseña solo va al entorno de cada psql (B2).
const entornoBase = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PG/i.test(k)))
entornoBase.PGSERVICEFILE = join(homedir(), '.nubio', 'no-existe-pg_service.conf')
const puerto = /^\d+$/.test(process.env.RESTAURAR_PUERTO ?? '') ? process.env.RESTAURAR_PUERTO : '5432'
const conexion = (usuario, base) => `host=localhost hostaddr=127.0.0.1 port=${puerto} user=${usuario} dbname=${base} sslmode=disable`

// psql siempre con -X (sin ~/.psqlrc) y -q
function correrPsql(usuario, clave, base, args) {
    const r = spawnSync(psql, ['-X', '-q', '-d', conexion(usuario, base), ...args], { encoding: 'utf8', env: { ...entornoBase, PGPASSWORD: clave } })
    if (r.error?.code === 'ENOENT') fallar(`No se encontró psql: revisá PG_BIN en ${archivoConfig}.`)
    return { codigo: r.status, salida: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

async function main() {
    // pg_restore 17.6 o más nuevo: desde ahí escribe \restrict y psql no
    // ejecuta comandos (\!) metidos en un backup (CVE-2025-8714)
    const version = spawnSync(pgRestore, ['--version'], { encoding: 'utf8', env: entornoBase })
    if (version.error?.code === 'ENOENT') fallar(`No se encontró pg_restore: revisá PG_BIN en ${archivoConfig}.`)
    const [mayor, menor] = (/(\d+)\.(\d+)/.exec(version.stdout ?? '') ?? []).slice(1).map(Number)
    if (!(mayor > 17 || (mayor === 17 && menor >= 6))) fallar(`Hace falta pg_restore 17.6 o más nuevo (está ${version.stdout?.trim()}).`)

    const leido = leerNombre(archivo.split(/[\\/]/).pop())
    const antiguedad = leido ? `, de hace ${Math.max(0, Math.round((Date.now() - leido.fecha) / 3_600_000))} h` : ''
    console.log(`Backup: ${archivo}${leido ? ` (base ${leido.base}${antiguedad})` : ''}`)
    console.log(`Destino: la base ${BASE_PRUEBA} de esta PC (127.0.0.1, puerto ${puerto}). Producción no se toca.\n`)

    // 1. La clave privada (solo en memoria), y que sea la pareja de la pública
    const privada = await leerOculto('Pegá la clave privada (AGE-SECRET-KEY-1...) y Enter: ')
    if (!/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/.test(privada)) fallar('Eso no parece una clave privada de age (empieza con AGE-SECRET-KEY-1).')
    const derivada = spawnSync(ageKeygen, ['-y'], { input: `${privada}\n`, encoding: 'utf8', env: entornoBase })
    if (derivada.error?.code === 'ENOENT') fallar(`No se encontró age-keygen: revisá AGE_BIN en ${archivoConfig}.`)
    if ((derivada.stdout ?? '').trim() !== publica) {
        fallar('Esta clave privada NO es la pareja de la pública de backup.env: con ella los backups no se abren. Revisá la que tenés guardada (gestor de contraseñas y papel).')
    }
    console.log('La clave es la pareja de la pública de backup.env.')

    // 2. La base de prueba, de cero, con dueño sin superusuario
    const clavePostgres = await leerOculto('Contraseña de tu Postgres local (usuario postgres): ')
    const claveRol = randomBytes(24).toString('base64url') // nueva en cada corrida
    const preparar = [
        `DROP DATABASE IF EXISTS ${BASE_PRUEBA}`,
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROL}') THEN CREATE ROLE ${ROL} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF; END $$`,
        `ALTER ROLE ${ROL} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${claveRol}'`,
        `CREATE DATABASE ${BASE_PRUEBA} OWNER ${ROL}`,
    ]
    for (const sql of preparar) {
        const r = correrPsql('postgres', clavePostgres, 'postgres', ['-v', 'ON_ERROR_STOP=1', '-c', sql])
        if (r.codigo !== 0) fallar(`No se pudo preparar la base de prueba: ${r.salida}`)
    }

    // 3. age -d → pg_restore → filtro → psql (como el rol sin superusuario, en una transacción)
    const errores = []
    const descifrar = spawn(age, ['--decrypt', '-i', '-', archivo], { env: entornoBase })
    descifrar.stdin.end(`${privada}\n`)
    const restore = spawn(pgRestore, ['--no-owner', '--no-privileges', '-f', '-'], { env: entornoBase })
    const carga = spawn(psql, ['-X', '-q', '-1', '-v', 'ON_ERROR_STOP=1', '-d', conexion(ROL, BASE_PRUEBA), '-o', process.platform === 'win32' ? 'NUL' : '/dev/null'],
        { env: { ...entornoBase, PGPASSWORD: claveRol }, stdio: ['pipe', 'inherit', 'pipe'] })
    for (const [nombre, p] of [['age', descifrar], ['pg_restore', restore], ['psql', carga]]) {
        p.stderr.on('data', (d) => errores.push(`${nombre}: ${d}`))
        p.on('error', (err) => errores.push(`${nombre}: ${err.code === 'ENOENT' ? 'no se encontró (revisá PG_BIN y AGE_BIN)' : err.message}`))
    }
    descifrar.stdout.pipe(restore.stdin)
    restore.stdin.on('error', () => { /* pg_restore se cortó: lo dice su código */ })
    carga.stdin.on('error', () => { /* psql se cortó: lo dice su código */ })
    const terminados = Promise.all([descifrar, restore, carga].map((p) => new Promise((r) => p.on('close', r))))

    const filtro = crearFiltroNeon()
    let sacadas = 0
    let cargaTerminada = false
    const cargaCerrada = once(carga, 'close').then(() => { cargaTerminada = true })
    try {
        for await (const linea of createInterface({ input: restore.stdout, crlfDelay: Infinity })) {
            if (cargaTerminada) break // psql se cortó (un error): no tiene sentido seguir
            if (!filtro(linea)) { sacadas++; continue }
            if (!carga.stdin.write(`${linea}\n`)) await Promise.race([once(carga.stdin, 'drain'), cargaCerrada])
        }
    } catch { /* un corte en la tubería: lo dicen los códigos */ }
    // Si psql terminó antes, age y pg_restore no tienen a quién escribirle (Case, M2)
    if (cargaTerminada) for (const p of [descifrar, restore]) if (p.exitCode === null) p.kill()
    carga.stdin.end()
    const [cAge, cRestore, cPsql] = await terminados
    if (cAge !== 0 || cRestore !== 0 || cPsql !== 0) {
        // Si psql se cortó primero, los otros siguen: se terminan (Case, M2)
        for (const p of [descifrar, restore]) if (p.exitCode === null) p.kill()
        fallar(`La restauración FALLÓ (age ${cAge}, pg_restore ${cRestore}, psql ${cPsql}): no confíes en este backup hasta revisarlo.\n${errores.join('').trim()}`)
    }
    console.log(`Restaurado (se sacaron ${sacadas} líneas propias de Neon).`)

    // 4. Qué quedó (y que no esté vacío)
    const conteo = correrPsql(ROL, claveRol, BASE_PRUEBA, ['-A', '-t', '-F', ' ', '-c',
        'SELECT (SELECT count(*) FROM cuentas), (SELECT count(*) FROM users), (SELECT count(*) FROM marcas), (SELECT count(*) FROM alertas), (SELECT count(*) FROM boletin_marcas)'])
    if (conteo.codigo !== 0 || !/^\d+( \d+){4}$/.test(conteo.salida)) fallar(`La restauración FALLÓ: no se pudieron contar las filas (${conteo.salida}).`)
    const [cuentas, usuarios, marcas, alertas, boletin] = conteo.salida.split(' ').map(Number)
    console.log(`\nEn el backup: ${cuentas} cuenta(s), ${usuarios} usuario(s), ${marcas} marca(s), ${alertas} alerta(s), ${boletin} marca(s) de boletín.`)
    if (cuentas < 1 || usuarios < 1) fallar('La restauración FALLÓ: el backup no tiene cuentas o usuarios.')

    // 5. La base de prueba es otra copia de los datos de los clientes
    if (conservarBase) {
        console.log(`\nLa base ${BASE_PRUEBA} queda para mirarla. Al terminar, borrala:`)
        console.log(`  & "${psql}" -h localhost -U postgres -c "DROP DATABASE ${BASE_PRUEBA}"`)
    } else {
        const borrado = correrPsql('postgres', clavePostgres, 'postgres', ['-c', `DROP DATABASE ${BASE_PRUEBA}`])
        if (borrado.codigo !== 0) fallar(`El backup se restauró bien, pero no se pudo borrar la base ${BASE_PRUEBA}: borrala a mano (${borrado.salida}).`)
        console.log(`\nBase ${BASE_PRUEBA} borrada. El backup se puede restaurar: la prueba salió bien.`)
    }
    console.log('Si pegaste la clave desde el portapapeles, vacialo: Win + V → "Borrar todo".')
}

main().catch((err) => fallar(`Error: ${err.message}`))
