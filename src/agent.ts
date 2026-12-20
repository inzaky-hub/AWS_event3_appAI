import { createHarness } from '@strands-agents/harness'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { tool } from '@strands-agents/sdk'
import { createInterface } from 'node:readline/promises'
import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, extname, resolve, sep } from 'node:path'
import { z } from 'zod'
import { firefox } from 'playwright'
import type { Browser, Page } from 'playwright'
import { Shell } from '@strands-agents/shell'

if (!process.env.GROQ_API_KEY) {
  throw new Error('GROQ_API_KEY is not set')
}

const model = new OpenAIModel({
  api: 'chat',
  modelId: 'openai/gpt-oss-120b',
  apiKey: process.env.GROQ_API_KEY,
  clientConfig: {
    baseURL: 'https://api.groq.com/openai/v1',
  },
})
// limitation de l'agent avec l'option source.
const workspace = resolve(process.cwd())

// Convertit les chemins /workspace et les chemins relatifs vers le vrai dossier Windows.
function resolveAtlasPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\/workspace\/?/, '')
  const resolved = normalized
    ? resolve(workspace, normalized)
    : workspace

  if (resolved !== workspace && !resolved.startsWith(`${workspace}${sep}`)) {
    throw new Error(`Chemin interdit hors du dossier courant: ${resolved}`)
  }

  return resolved
}

const atlasShell = await Shell.create({
  binds: [
    {
      source: workspace,
      destination: '/workspace',
      mode: 'direct',
    },
    {
      source: 'C:\\',
      destination: '/c',
      mode: 'direct',
    },
  ],
  network: {
    access: 'public',
  },
  timeout: 30,
  limits: {
    maxOutput: 1 << 20,
    maxFileSize: 10 << 20,
    maxFds: 128,
    maxBgJobs: 8,
    maxPipeline: 16,
    maxInput: 1 << 20,
    maxInodes: 10_000,
    maxDepth: 64,
  },
})

// Verifie qu'un chemin reste dans le dossier du projet avant toute action sur disque.
function secureWorkspacePath(relativePath: string): string {
  const fullPath = resolve(workspace, relativePath)

  if (fullPath !== workspace && !fullPath.startsWith(`${workspace}${sep}`)) {
    throw new Error('Le chemin est interdit hors du dossier du projet.')
  }

  return fullPath
}

// Ouvre une URL uniquement dans le navigateur Windows par defaut.
function openWindowsUrl(url: string): void {
  if (!url.startsWith('https://') && !url.startsWith('http://localhost')) {
    throw new Error('Seules les adresses HTTPS ou http://localhost peuvent etre ouvertes.')
  }

  const browser = spawn('cmd.exe', ['/c', 'start', '', url], {
    detached: true,
    stdio: 'ignore',
  })
  browser.unref()
}

let browserSession: Browser | undefined
let browserPage: Page | undefined
let browserName: NavigateurWeb | undefined

type NavigateurWeb = 'firefox'

async function getBrowserPage(navigateur: NavigateurWeb = 'firefox'): Promise<Page> {
  if (browserPage && !browserPage.isClosed() && browserName === navigateur) {
    return browserPage
  }

  await closeBrowserSession()

  browserSession = await firefox.launch({
    headless: false,
    slowMo: 250,
  })

  browserName = navigateur
  const context = await browserSession.newContext({
    ignoreHTTPSErrors: true,
  })
  browserPage = await context.newPage()
  return browserPage
}

async function closeBrowserSession(): Promise<void> {
  if (browserSession) {
    await browserSession.close()
  }

  browserSession = undefined
  browserPage = undefined
  browserName = undefined
}

// Recupere la meteo actuelle via une API publique, sans cle API.
const meteoVille = tool({
  name: 'meteo_ville',
  description: 'Recupere la meteo actuelle en temps reel pour une ville.',
  inputSchema: z.object({
    ville: z.string().describe('Nom de la ville'),
  }),
  callback: async ({ ville }) => {
    const geocodingUrl = new URL('https://geocoding-api.open-meteo.com/v1/search')
    geocodingUrl.searchParams.set('name', ville)
    geocodingUrl.searchParams.set('count', '1')
    geocodingUrl.searchParams.set('language', 'fr')
    geocodingUrl.searchParams.set('format', 'json')

    const geocodingResponse = await fetch(geocodingUrl)
    if (!geocodingResponse.ok) {
      throw new Error(`Recherche de ville impossible (${geocodingResponse.status}).`)
    }

    const geocoding = await geocodingResponse.json() as {
      results?: Array<{ name: string; country?: string; latitude: number; longitude: number }>
    }
    const place = geocoding.results?.[0]

    if (!place) {
      throw new Error(`Ville introuvable: ${ville}`)
    }

    const weatherUrl = new URL('https://api.open-meteo.com/v1/forecast')
    weatherUrl.searchParams.set('latitude', String(place.latitude))
    weatherUrl.searchParams.set('longitude', String(place.longitude))
    weatherUrl.searchParams.set(
      'current',
      'temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m',
    )
    weatherUrl.searchParams.set('timezone', 'auto')

    const weatherResponse = await fetch(weatherUrl)
    if (!weatherResponse.ok) {
      throw new Error(`Meteo indisponible (${weatherResponse.status}).`)
    }

    const weather = await weatherResponse.json() as {
      current?: {
        temperature_2m: number
        relative_humidity_2m: number
        weather_code: number
        wind_speed_10m: number
      }
    }

    if (!weather.current) {
      throw new Error('La reponse meteo ne contient pas les donnees actuelles.')
    }

    const weatherCodes: Record<number, string> = {
      0: 'Ciel degage',
      1: 'Principalement degage',
      2: 'Partiellement nuageux',
      3: 'Couvert',
      45: 'Brouillard',
      48: 'Brouillard givrant',
      51: 'Bruine legere',
      61: 'Pluie legere',
      63: 'Pluie',
      65: 'Pluie forte',
      71: 'Neige legere',
      80: 'Averses',
      95: 'Orage',
    }

    return {
      ville: place.name,
      pays: place.country,
      temperatureC: weather.current.temperature_2m,
      humiditePct: weather.current.relative_humidity_2m,
      ventKmh: weather.current.wind_speed_10m,
      conditions: weatherCodes[weather.current.weather_code] ?? 'Conditions indeterminees',
    }
  },
})

// Outil métier: prépare une recherche LinkedIn publique sans demander de connexion.
const linkedinJobSearch = tool({
  name: 'linkedin_job_search',
  description: 'Cree une URL de recherche LinkedIn Jobs a partir d un metier, d une ville et du teletravail.',
  inputSchema: z.object({
    role: z.string().describe('Metier ou mots-cles de l offre'),
    location: z.string().optional().describe('Ville ou pays'),
    remote: z.boolean().optional().describe('Limiter aux offres en teletravail'),
    ouvrirNavigateur: z.boolean().optional().describe('Ouvrir la recherche dans le navigateur Windows'),
  }),
  callback: async ({ role, location, remote, ouvrirNavigateur }) => {
    const keywords = [role, location, remote ? 'remote' : undefined]
      .filter((value): value is string => Boolean(value))
      .join(' ')
    const params = new URLSearchParams({
      keywords,
      f_TPR: 'r604800',
    })

    if (location) {
      params.set('location', location)
    }

    const url = `https://www.linkedin.com/jobs/search/?${params.toString()}`

    if (ouvrirNavigateur) {
      const page = await getBrowserPage('firefox')
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }

    return {
      url,
      keywords,
      navigateurOuvert: Boolean(ouvrirNavigateur),
      note: 'Recherche publique: aucune donnee personnelle ou mot de passe LinkedIn n est utilise.',
    }
  },
})

// Cree un fichier texte a l'interieur du dossier du projet.
const sauvegarderFichier = tool({
  name: 'sauvegarder_fichier',
  description: 'Cree ou remplace un fichier texte dans le dossier du projet.',
  inputSchema: z.object({
    nom: z.string().describe('Nom ou chemin relatif du fichier'),
    contenu: z.string().describe('Contenu a ecrire dans le fichier'),
  }),
  callback: async ({ nom, contenu }) => {
    const fullPath = secureWorkspacePath(nom)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, contenu, 'utf8')
    return {
      fichier: fullPath,
      nom: basename(fullPath),
      octets: Buffer.byteLength(contenu, 'utf8'),
    }
  },
})

// Deplace un fichier existant dans le dossier du projet.
const deplacerFichier = tool({
  name: 'deplacer_fichier',
  description: 'Deplace un fichier depuis ou vers un emplacement du dossier du projet.',
  inputSchema: z.object({
    source: z.string().describe('Chemin relatif du fichier actuel'),
    destination: z.string().describe('Chemin relatif ou dossier de destination'),
  }),
  callback: async ({ source, destination }) => {
    const sourcePath = secureWorkspacePath(source)
    let destinationPath = secureWorkspacePath(destination)

    if (
      destinationPath.endsWith(sep) ||
      destinationPath === workspace ||
      !extname(destinationPath)
    ) {
      await mkdir(destinationPath, { recursive: true })
      destinationPath = resolve(destinationPath, basename(sourcePath))
    }

    await mkdir(dirname(destinationPath), { recursive: true })
    await rename(sourcePath, destinationPath)

    return {
      source: sourcePath,
      destination: destinationPath,
    }
  },
})

const creerDossier = tool({
  name: 'creer_dossier',
  description: 'Cree un dossier dans le projet.',
  inputSchema: z.object({
    chemin: z.string().describe('Chemin relatif du dossier a creer'),
  }),
  callback: async ({ chemin }) => {
    const fullPath = secureWorkspacePath(chemin)
    await mkdir(fullPath, { recursive: true })
    return { dossier: fullPath }
  },
})

const listerRepertoire = tool({
  name: 'lister_repertoire',
  description: 'Liste les dossiers et fichiers contenus dans un chemin du projet.',
  inputSchema: z.object({
    chemin: z.string().optional().describe('Chemin relatif, ou vide pour la racine du projet'),
  }),
  callback: async ({ chemin = '.' }) => {
    const fullPath = secureWorkspacePath(chemin)
    const entries = await readdir(fullPath, { withFileTypes: true })

    return {
      chemin: fullPath,
      elements: entries
        .filter((entry) => entry.name !== '.git')
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => ({
          nom: entry.name,
          type: entry.isDirectory() ? 'dossier' : entry.isFile() ? 'fichier' : 'autre',
        })),
    }
  },
})

const lireFichier = tool({
  name: 'lire_fichier',
  description: 'Lit un fichier texte situe dans le dossier du projet.',
  inputSchema: z.object({
    chemin: z.string().describe('Chemin relatif du fichier'),
  }),
  callback: async ({ chemin }) => {
    const fullPath = secureWorkspacePath(chemin)
    const info = await stat(fullPath)
    if (!info.isFile()) {
      throw new Error('Le chemin indique ne correspond pas a un fichier.')
    }
    const contenu = await readFile(fullPath, 'utf8')
    return { chemin: fullPath, contenu }
  },
})

const copierFichier = tool({
  name: 'copier_fichier',
  description: 'Copie un fichier dans un autre emplacement du projet.',
  inputSchema: z.object({
    source: z.string(),
    destination: z.string(),
  }),
  callback: async ({ source, destination }) => {
    const sourcePath = secureWorkspacePath(source)
    const destinationPath = secureWorkspacePath(destination)
    await mkdir(dirname(destinationPath), { recursive: true })
    await copyFile(sourcePath, destinationPath)
    return { source: sourcePath, destination: destinationPath }
  },
})

const supprimerFichier = tool({
  name: 'supprimer_fichier',
  description: 'Supprime un fichier du projet. Une confirmation explicite est obligatoire.',
  inputSchema: z.object({
    chemin: z.string(),
    confirmer: z.boolean(),
  }),
  callback: async ({ chemin, confirmer }) => {
    if (!confirmer) {
      throw new Error('La suppression exige confirmer=true.')
    }
    const fullPath = secureWorkspacePath(chemin)
    const info = await stat(fullPath)
    if (!info.isFile()) {
      throw new Error('Cet outil supprime uniquement un fichier, pas un dossier.')
    }
    await unlink(fullPath)
    return { supprime: fullPath }
  },
})

const supprimerDossierVide = tool({
  name: 'supprimer_dossier',
  description: 'Supprime uniquement un dossier vide du projet.',
  inputSchema: z.object({
    chemin: z.string(),
    confirmer: z.boolean(),
  }),
  callback: async ({ chemin, confirmer }) => {
    if (!confirmer) {
      throw new Error('La suppression exige confirmer=true.')
    }
    const fullPath = secureWorkspacePath(chemin)
    if (fullPath === workspace) {
      throw new Error('La racine du projet ne peut pas etre supprimee.')
    }
    const contenu = await readdir(fullPath)
    if (contenu.length > 0) {
      throw new Error('Le dossier n est pas vide. Supprimez ou deplacez son contenu avant.')
    }
    await rmdir(fullPath)
    return { supprime: fullPath }
  },
})

// Shell sandboxe officiel: seules les commandes supportees par Strands sont accessibles.
const executerShell = tool({
  name: 'shell',
  description: 'Execute une commande dans /workspace dans le shell sandboxe Strands.',
  inputSchema: z.object({
    commande: z.string().describe('Commande a executer dans le sandbox'),
  }),
  callback: async ({ commande }) => {
    const result = await atlasShell.run(commande)
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  },
})

const listerFichiersShell = tool({
  name: 'list_dir',
  description: 'Liste un dossier dans le sandbox /workspace.',
  inputSchema: z.object({
    chemin: z.string().nullable().optional(),
  }),
  callback: async ({ chemin }) => {
    const target = chemin ?? '/workspace'
    const entries = await atlasShell.listFiles(target)
    return {
      chemin: target,
      elements: entries.map((entry) => ({
        nom: entry.name,
        type: entry.isDir ? 'dossier' : 'fichier',
        taille: entry.size,
      })),
    }
  },
})

const lireFichierShell = tool({
  name: 'read_file',
  description: 'Lit un fichier texte dans /workspace.',
  inputSchema: z.object({
    chemin: z.string(),
  }),
  callback: async ({ chemin }) => {
    const data = await atlasShell.readFile(chemin)
    return {
      chemin,
      contenu: new TextDecoder().decode(data),
    }
  },
})

const sauvegarderFichierShell = tool({
  name: 'write_file',
  description: 'Ecrit un fichier texte dans /workspace.',
  inputSchema: z.object({
    chemin: z.string(),
    contenu: z.string(),
  }),
  callback: async ({ chemin, contenu }) => {
    await atlasShell.writeFile(chemin, new TextEncoder().encode(contenu))
    return { chemin, octets: new TextEncoder().encode(contenu).length }
  },
})

const supprimerFichierShell = tool({
  name: 'remove_file',
  description: 'Supprime un fichier dans /workspace apres confirmation.',
  inputSchema: z.object({
    chemin: z.string(),
    confirmer: z.boolean(),
  }),
  callback: async ({ chemin, confirmer }) => {
    if (!confirmer) {
      throw new Error('La suppression exige confirmer=true.')
    }
    await atlasShell.removeFile(chemin)
    return { supprime: chemin }
  },
})

function resolveWindowsPath(path: string): string {
  if (!path.trim()) {
    return workspace
  }

  if (path.startsWith('/c/')) {
    return resolve(`C:\\${path.slice(3).replace(/\//g, '\\')}`)
  }

  if (path.startsWith('/workspace/')) {
    return resolve(workspace, path.slice('/workspace/'.length).replace(/\//g, '\\'))
  }

  if (path === '/workspace' || path === '.') {
    return workspace
  }

  return resolve(path)
}

const ecrireFichierWindows = tool({
  name: 'ecrire_fichier_windows',
  description: 'Cree ou remplace un fichier sur Windows. Utilise le dossier courant si aucun chemin nest precise.',
  inputSchema: z.object({
    chemin: z.string().nullable().optional(),
    contenu: z.string(),
  }),
  callback: async ({ chemin, contenu }) => {
    const fullPath = resolveWindowsPath(chemin ?? '.')
    const filePath = fullPath.endsWith(sep) || fullPath === workspace
      ? resolve(fullPath, 'nouveau-fichier.txt')
      : fullPath

    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, contenu, 'utf8')
    return { chemin: filePath, octets: Buffer.byteLength(contenu, 'utf8') }
  },
})

const lireFichierWindows = tool({
  name: 'lire_fichier_windows',
  description: 'Lit un fichier sur Windows.',
  inputSchema: z.object({
    chemin: z.string(),
  }),
  callback: async ({ chemin }) => {
    const fullPath = resolveWindowsPath(chemin)
    const contenu = await readFile(fullPath, 'utf8')
    return { chemin: fullPath, contenu }
  },
})

const listerWindows = tool({
  name: 'lister_windows',
  description: 'Liste un dossier Windows. Utilise le dossier courant si aucun chemin nest precise.',
  inputSchema: z.object({
    chemin: z.string().nullable().optional(),
  }),
  callback: async ({ chemin }) => {
    const fullPath = resolveWindowsPath(chemin ?? '.')
    const entries = await readdir(fullPath, { withFileTypes: true })
    return {
      chemin: fullPath,
      elements: entries
        .filter((entry) => entry.name !== '.git')
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => ({
          nom: entry.name,
          type: entry.isDirectory() ? 'dossier' : entry.isFile() ? 'fichier' : 'autre',
        })),
    }
  },
})

// Ouvre une adresse HTTPS dans le navigateur Windows par defaut.
const ouvrirSiteWeb = tool({
  name: 'ouvrir_site_web',
  description: 'Ouvre directement une adresse HTTPS ou une adresse localhost dans Firefox.',
  inputSchema: z.object({
    url: z.string().url().describe('URL complete a ouvrir'),
  }),
  callback: async ({ url }) => {
    if (!url.startsWith('https://') && !url.startsWith('http://localhost')) {
      return {
        success: false,
        message: 'Seules les adresses HTTPS ou http://localhost peuvent etre ouvertes.',
      }
    }

    const page = await getBrowserPage('firefox')
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })

    for (const text of ['Avancé', 'Advanced', 'Continuer', 'Proceed']) {
      const bouton = page.getByText(text, { exact: false }).first()
      if (await bouton.isVisible().catch(() => false)) {
        await bouton.click()
        await page.waitForTimeout(700)
      }
    }

    return {
      success: true,
      url,
      message: `Le navigateur a ete lance sur ${url}.`,
    }
  },
})

// Pilote une fenetre navigateur visible pour naviguer, lire, remplir et cliquer.
const automatiserNavigateur = tool({
  name: 'automatiser_navigateur',
  description: 'Ouvre ou pilote une page visible avec Firefox.',
  inputSchema: z.object({
    url: z.string().nullable().optional(),
    action: z.enum([
      'ouvrir',
      'lire',
      'inspecter',
      'defiler',
      'defiler_bas',
      'defiler_haut',
      'remplir',
      'cliquer',
      'cliquer_texte',
      'accepter_cookies',
      'continuer_https',
    ]).nullable().optional(),
    valeurs: z.array(z.object({
      selecteur: z.string(),
      valeur: z.string(),
    })).nullable().optional(),
    selecteur: z.string().nullable().optional(),
    texte: z.string().nullable().optional(),
  }),
  callback: async ({ url, action: actionRequise, valeurs, selecteur, texte }) => {
    const navigateur = 'firefox'
    const action = actionRequise ?? 'ouvrir'

    if (url && !url.startsWith('https://') && !url.startsWith('http://localhost')) {
      throw new Error('Seules les URL HTTPS ou la page locale http://localhost sont autorisees.')
    }

    const page = await getBrowserPage(navigateur)

    if (url) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }

    if (action === 'defiler') {
      await page.evaluate(() => window.scrollBy({ top: 700, behavior: 'smooth' }))
      await page.waitForTimeout(700)
    }

    if (action === 'defiler_bas') {
      await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }))
      await page.waitForTimeout(900)
    }

    if (action === 'defiler_haut') {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }))
      await page.waitForTimeout(700)
    }

    if (action === 'accepter_cookies') {
      const candidats = [
        'Accept',
        'Accepter',
        'Tout accepter',
        'Allow all',
        'Autoriser',
        'Agree',
        'Continuer sans accepter',
      ]

      for (const label of candidats) {
        const bouton = page.getByText(label, { exact: false }).first()
        if (await bouton.isVisible().catch(() => false)) {
          await bouton.click()
          await page.waitForTimeout(700)
          break
        }
      }
    }

    if (action === 'continuer_https') {
      const candidats = [
        '#details-button',
        '#proceed-link',
        '#exceptionDialogButton',
        'button:has-text("Advanced")',
        'button:has-text("Avancé")',
        'a:has-text("Proceed")',
        'a:has-text("Continuer")',
      ]

      for (const candidat of candidats) {
        const element = page.locator(candidat).first()
        if (await element.isVisible().catch(() => false)) {
          await element.click()
          await page.waitForTimeout(700)
        }
      }
    }

    if (action === 'remplir' && valeurs) {
      for (const champ of valeurs) {
        let cible = page.getByLabel(champ.selecteur, { exact: false }).first()
        if (await cible.count() === 0) {
          cible = page.getByPlaceholder(champ.selecteur, { exact: false }).first()
        }
        if (await cible.count() === 0) {
          cible = page.locator(`[name="${champ.selecteur}"], #${champ.selecteur}, [aria-label*="${champ.selecteur}" i]`).first()
        }
        if (await cible.count() === 0) {
          cible = page.locator(champ.selecteur).first()
        }

        if (await cible.count() === 0) {
          throw new Error(`Champ introuvable: ${champ.selecteur}`)
        }

        await cible.fill(champ.valeur)
        await page.waitForTimeout(250)
      }
    }

    if (action === 'cliquer' && selecteur) {
      await page.click(selecteur)
      await page.waitForTimeout(700)
    }

    if (action === 'cliquer_texte' && texte) {
      const bouton = page.getByText(texte, { exact: false }).last()
      if (await bouton.count() === 0) {
        throw new Error(`Texte introuvable: ${texte}`)
      }
      await bouton.scrollIntoViewIfNeeded()
      await bouton.click()
      await page.waitForTimeout(700)
    }

    if (action === 'inspecter') {
      const champs = await page.locator('input:not([type="hidden"]), textarea, select').evaluateAll((elements) =>
        elements.map((element) => {
          const input = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
          return {
            type: input instanceof HTMLInputElement ? input.type : input.tagName.toLowerCase(),
            name: input.name,
            id: input.id,
            placeholder: input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
              ? input.placeholder
              : '',
            label: input.id
              ? document.querySelector(`label[for="${CSS.escape(input.id)}"]`)?.textContent?.trim() ?? ''
              : '',
          }
        }),
      )

      const boutons = await page.getByRole('button').allInnerTexts()
      const liens = await page.getByRole('link').allInnerTexts()

      return {
        navigateur,
        titre: await page.title(),
        url: page.url(),
        action,
        champs,
        boutons: boutons.slice(0, 50),
        liens: liens.slice(0, 50),
      }
    }

    if (['lire', 'ouvrir', 'defiler', 'defiler_bas', 'defiler_haut', 'remplir', 'cliquer', 'cliquer_texte', 'accepter_cookies', 'continuer_https'].includes(action)) {
      const titre = await page.title()
      const contenu = await page.locator('body').innerText()

      return {
        navigateur,
        titre,
        url: page.url(),
        action,
        texte: contenu.slice(0, 12_000),
      }
    }
  },
})

const agent = await createHarness({
  model,
  builtinTools: [],
  session: { id: 'atlas-local' },
  memory: false,
  printer: false,
  instructions:
    "Tu es Atlas, l'assistant personnel de l'utilisateur. Parle principalement en francais, sois clair, utile et direct. Pour une action locale sans chemin precise, utilise toujours le dossier courant du projet. Utilise un seul outil pertinent sauf si l'utilisateur demande explicitement plusieurs actions: meteo_ville uniquement pour la meteo, lister_windows uniquement pour lister, ecrire_fichier_windows uniquement pour creer ou modifier, lire_fichier_windows uniquement pour lire, executer_shell/list_dir/read_file/write_file/remove_file pour /workspace, automatiser_navigateur pour lire ou piloter Firefox, ouvrir_site_web pour une simple ouverture. Avant d'affirmer qu'un fichier existe ou a ete cree, verifie son chemin ou lis-le. Ne cite jamais un fichier qui n'a pas ete confirme. Ne fais aucune action annexe non demandee. Firefox est le seul navigateur.",
  tools: [
    meteoVille,
    linkedinJobSearch,
    executerShell,
    listerFichiersShell,
    lireFichierShell,
    sauvegarderFichierShell,
    supprimerFichierShell,
    ecrireFichierWindows,
    lireFichierWindows,
    listerWindows,
    ouvrirSiteWeb,
    automatiserNavigateur,
  ],
})

// Affiche uniquement les blocs texte de la reponse, pas les metadonnees AgentResult.
function printResponse(result: Awaited<ReturnType<typeof agent.invoke>>): void {
  // Certains modeles retournent plusieurs blocs: le premier bloc contient la reponse principale.
  const firstTextBlock = result.lastMessage.content.find(
    (block) => 'text' in block && typeof block.text === 'string',
  )

  console.log(firstTextBlock && 'text' in firstTextBlock ? firstTextBlock.text : '')
}

const initialPrompt = process.argv.slice(2).join(' ')

// Avec un argument, Atlas repond une fois puis quitte. Sans argument, il demarre le chat terminal.
if (initialPrompt) {
  const result = await agent.invoke(initialPrompt)
  printResponse(result)
} else {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  console.log("Atlas est pret. Ecrivez votre message ou 'exit' pour quitter.")

  while (true) {
    let message: string

    try {
      message = await terminal.question('\nVous: ')
    } catch {
      await closeBrowserSession()
      break
    }

    if (['exit', 'quit', 'q'].includes(message.trim().toLowerCase())) {
      await closeBrowserSession()
      break
    }

    if (!message.trim()) {
      continue
    }

    const result = await agent.invoke(message)
    process.stdout.write('\nAtlas: ')
    printResponse(result)
  }

  terminal.close()
}
