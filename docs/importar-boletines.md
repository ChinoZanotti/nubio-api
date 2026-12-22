# Importar boletines diarios de DINAPI

Pasos para cargar en producción los boletines **diarios** (`boletin_marcas_principales_aaaa-mm-dd.csv`).
Todos los comandos son para **PowerShell** y se corren desde `c:\dev\nubio-api-produccion`.

> **Por qué esa carpeta** (noviembre 2026): es una segunda copia del repo (`git worktree`) que está siempre en `main`, el código que corre en producción. `c:\dev\nubio-api` se usa para desarrollar y puede estar en otra rama, con cambios a medias: un importador de esa rama podría fallar contra Neon o generar alertas con un motor que todavía no está deployado. Las dos carpetas comparten la historia de Git: un commit hecho en una se ve en la otra. Antes de importar, `git pull` en esta carpeta para tener el último `main`.

> ⚠️ No abras los CSV con Excel ni los guardes desde ahí: convierte números en fechas ("595" → "17/08/1901") y borra ceros a la izquierda. Para mirarlos, VS Code.

---

## 1. Ver cuál fue el último boletín cargado

```powershell
cd c:\dev\nubio-api-produccion
git pull
Get-ChildItem data\boletines\*.csv | Select-Object -Last 3 -ExpandProperty Name
```

Bajá de DINAPI los días hábiles posteriores a ese.

## 2. Copiar los descargados con el nombre correcto

Copia cada `boletin_marcas_principales_aaaa-mm-dd.csv` de Descargas a `data\boletines\aaaa-mm-dd.csv`. Si alguno ya existe, no lo pisa.

```powershell
Get-ChildItem "$HOME\Downloads\boletin_marcas_principales_*.csv" | ForEach-Object {
  $destino = "data\boletines\" + ($_.Name -replace '^boletin_marcas_principales_', '')
  if (Test-Path $destino) { "Ya existe: $destino" }
  else { Copy-Item $_.FullName $destino; "Copiado:  $destino" }
}
```

Si los bajaste a otra carpeta, cambiá `$HOME\Downloads`.

### 2 b. Comparar con la API de DINAPI (prueba en paralelo, diciembre de 2026)

Mientras se prueba la descarga automática, después de copiar los bajados a mano, pedí los mismos días a la API (cambiá las fechas; con una sola fecha baja un día):

```powershell
npm run descargar-boletin -- 2026-12-21 2026-12-22
```

Como los archivos ya existen, no los toca: los compara. Lo esperable es `igual al CSV que ya estaba` en cada día. Si dice `DIFERENTE` o `ERROR`, guardá lo que imprimió y avisá antes de seguir; el boletín bajado a mano se importa igual. `sin datos` quiere decir que DINAPI todavía no lo publicó en la API.

Sin haberlo bajado a mano, el mismo comando escribe el CSV en `data\boletines` y se sigue desde el paso 3.

**Si el boletín ya se importó desde la API** (por ejemplo, porque la página de DINAPI no andaba) y después lo bajaste a mano, el paso 2 dice `Ya existe` y no lo copia. Para compararlo, copiá los bajados a una carpeta aparte y apuntá el comando ahí (cambiá las fechas):

```powershell
$comparar = "$env:TEMP\boletines-a-mano"
New-Item -ItemType Directory -Force $comparar | Out-Null
Get-ChildItem "$HOME\Downloads\boletin_marcas_principales_*.csv" | ForEach-Object {
  Copy-Item $_.FullName (Join-Path $comparar ($_.Name -replace '^boletin_marcas_principales_', ''))
}
npm run descargar-boletin -- 2026-12-18 2026-12-21 "--carpeta=$comparar"
Remove-Item -Recurse $comparar
```

Se lee igual que arriba. Si en vez de comparar dice `N filas → ...\boletines-a-mano\...`, no encontró ese día en Descargas: lo bajó de la API a la carpeta aparte, que se borra al final. Si todo dice `igual`, no hay nada que importar ni corregir: borrá los de Descargas a mano. El paso 8 no los borra porque no son idénticos byte a byte a los de `data\boletines`. Desde el 22/12/2026 la página de DINAPI genera los CSV con fin de línea de Linux (LF) y el script con el de Windows (CRLF), y a veces el signo cambia de mayúsculas ("TRIDIMENSIONAL" o "Tridimensional"). Ninguna de las dos cosas cambia lo que se guarda: el importador lee los dos fines de línea y guarda el signo como letra (`T`).

## 3. Ver qué boletines son nuevos

Los nuevos son los que Git todavía no tiene: los que no se commitearon.

```powershell
$nuevos = git ls-files --others --exclude-standard data/boletines
$nuevos
```

Tiene que listar justo los que copiaste. Si sale vacío, no hay nada para importar.

## 4. (Opcional) Probar contra la base local

Usa el `DATABASE_URL` del `.env`.

```powershell
foreach ($f in $nuevos) { npm run importar-boletin -- $f }
```

## 5. Importar a producción (Neon)

Copiá la connection string del dashboard de Neon y pegala cuando la pida. Con `Read-Host`, la URL no queda en el historial de la terminal.

```powershell
$env:DATABASE_URL = Read-Host "Connection string de Neon"
foreach ($f in $nuevos) { npm run importar-boletin -- $f }
Remove-Item Env:DATABASE_URL
```

**No te saltees el `Remove-Item`**: sin él, la terminal sigue apuntando a producción y cualquier script que corras después escribe en la base real.

Si se corta por la mitad, se puede volver a correr entero. La tabla tiene `UNIQUE (fecha_publicacion, expediente)`, así que no duplica nada.

### Cómo leer lo que imprime

| Línea | Qué significa |
|---|---|
| `Insertadas` | Filas nuevas que entraron. |
| `Ya existían` | Ya estaban cargadas (reimportación). No es un problema. |
| `Con error` | Filas que no pasaron la validación y quedaron afuera; abajo dice fila y motivo. Revisarlas en el buscador de DINAPI. |
| `Alertas nuevas (fecha)` | Alertas generadas contra las marcas de todos los usuarios. No hay que correr nada más. |

## 6. Revisar en la app

- **Boletines DINAPI**: ordená por fecha y fijate que aparezcan los días nuevos.
- **Alertas**: mirá si hay nuevas.

## 7. Commit y push de los CSV

Cambiá las fechas del mensaje.

```powershell
git add data/boletines
git commit -m "agrega boletines del 25 al 27 de noviembre"
git push
```

El aviso *"LF will be replaced by CRLF"* es normal: es solo el fin de línea de Windows y el importador lee los dos formatos. El push hace que Render vuelva a deployar el backend, aunque no haya cambios de código.

## 8. Borrar los descargados de Descargas

Ya quedaron en `data\boletines` y en Git: la copia de Descargas sobra y, si queda, en la próxima carga el paso 2 la vuelve a mirar. Borra cada `boletin_marcas_principales_*.csv` solo si su copia en `data\boletines` es idéntica (mismo hash); si no, lo deja y avisa.

```powershell
Get-ChildItem "$HOME\Downloads\boletin_marcas_principales_*.csv" | ForEach-Object {
  $destino = "data\boletines\" + ($_.Name -replace '^boletin_marcas_principales_', '')
  if ((Test-Path $destino) -and (Get-FileHash $_.FullName).Hash -eq (Get-FileHash $destino).Hash) {
    Remove-Item $_.FullName; "Borrado:  $($_.Name)"
  }
  else { "Lo dejo (no está copiado o es distinto): $($_.Name)" }
}
```

`Remove-Item` no pasa por la Papelera. Por eso compara antes: un archivo que no se copió (por ejemplo, el paso 2 dijo *"Ya existe"* pero el descargado es otro) queda en Descargas para revisarlo a mano. Si usaste el reporte semanal, borralo también de Descargas una vez importados y commiteados los diarios.

---

## Si solo tenés el reporte semanal ("Marcas Recibidas")

Antes del paso 3, convertilo a diarios. No pisa archivos que ya existan:

```powershell
npm run convertir-boletin-semanal -- "$HOME\Downloads\<reporte>.csv" data\boletines
```

El reporte semanal pasa por Excel: el conversor avisa los valores que parecen fechas y propone el valor probable. Verificá cada uno en el buscador de DINAPI y corregí el CSV a mano antes de importar. Si existe el diario, usá siempre el diario.
