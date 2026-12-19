import { createHarness } from '@strands-agents/harness'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { tool } from '@strands-agents/sdk'
import { createInterface } from 'node:readline/promises'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, extname, resolve, sep } from 'node:path'
import { z } from 'zod'
import { chromium, firefox } from 'playwright'
import type { Browser, Page } from 'playwright'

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

const workspace = resolve(process.cwd())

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
  if (!url.startsWith('https://')) {
    throw new Error('Seules les adresses HTTPS peuvent etre ouvertes.')
  }

  const browser = spawn('cmd.exe', ['/c', 'start', '', url], {
    detached: true,
    stdio: 'ignore',
  })
  browser.unref()
}

let browserSession: Browser | undefined
let browserPage: Page | undefined

type NavigateurWeb = 'firefox' | 'chrome' | 'edge'

async function getBrowserPage(navigateur: NavigateurWeb = 'firefox'): Promise<Page> {
  if (browserPage && !browserPage.isClosed()) {
    return browserPage
  }

  if (navigateur === 'firefox') {
    browserSession = await firefox.launch({
      headless: false,
      slowMo: 250,
    })
  } else {
    browserSession = await chromium.launch({
      headless: false,
      slowMo: 250,
      channel: navigateur === 'edge' ? 'msedge' : 'chrome',
    })
  }

  const context = await browserSession.newContext()
  browserPage = await context.newPage()
  return browserPage
}

async function closeBrowserSession(): Promise<void> {
  if (browserSession) {
    await browserSession.close()
  }

  browserSession = undefined
  browserPage = undefined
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
  callback: ({ role, location, remote, ouvrirNavigateur }) => {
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
      openWindowsUrl(url)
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

// Execute seulement les actions Git en lecture demandees par l'assistant.
const executerCommande = tool({
  name: 'executer_commande',
  description: 'Execute une action locale autorisee: verifier Git ou afficher les tags Git.',
  inputSchema: z.object({
    action: z.enum(['git_status', 'git_tags']).describe('Action locale autorisee'),
  }),
  callback: async ({ action }) => {
    const { execFile } = await import('node:child_process')

    const args = action === 'git_status'
      ? ['--no-pager', 'status', '--short', '--branch']
      : ['--no-pager', 'tag', '--sort=-creatordate']

    const result = await new Promise<{ stdout: string; stderr: string }>((resolveResult, reject) => {
      execFile('git', args, { cwd: workspace, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          reject(error)
          return
        }
        resolveResult({ stdout, stderr })
      })
    })

    return {
      action,
      sortie: result.stdout.trim(),
      erreur: result.stderr.trim(),
    }
  },
})

// Ouvre une adresse HTTPS dans le navigateur Windows par defaut.
const ouvrirSiteWeb = tool({
  name: 'ouvrir_site_web',
  description: 'Ouvre directement une adresse HTTPS dans le navigateur de l ordinateur.',
  inputSchema: z.object({
    url: z.string().url().describe('URL HTTPS complete a ouvrir'),
  }),
  callback: async ({ url }) => {
    if (!url.startsWith('https://')) {
      return {
        success: false,
        message: 'Seules les adresses HTTPS peuvent etre ouvertes.',
      }
    }

    openWindowsUrl(url)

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
  description: 'Ouvre ou pilote une page visible avec Firefox, Chrome ou Edge.',
  inputSchema: z.object({
    navigateur: z.enum(['firefox', 'chrome', 'edge']).nullable().optional(),
    url: z.string().nullable().optional(),
    action: z.enum(['ouvrir', 'lire', 'defiler', 'remplir', 'cliquer']).nullable().optional(),
    valeurs: z.array(z.object({
      selecteur: z.string(),
      valeur: z.string(),
    })).nullable().optional(),
    selecteur: z.string().nullable().optional(),
  }),
  callback: async ({ navigateur: navigateurRequis, url, action: actionRequise, valeurs, selecteur }) => {
    const navigateur = navigateurRequis ?? 'firefox'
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

    if (action === 'remplir' && valeurs) {
      for (const champ of valeurs) {
        await page.fill(champ.selecteur, champ.valeur)
        await page.waitForTimeout(250)
      }
    }

    if (action === 'cliquer' && selecteur) {
      await page.click(selecteur)
      await page.waitForTimeout(700)
    }

    if (action === 'lire' || action === 'ouvrir' || action === 'defiler' || action === 'remplir' || action === 'cliquer') {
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
  session: false,
  memory: false,
  printer: false,
  instructions:
    "Tu es Atlas, l'assistant personnel de l'utilisateur. Parle principalement en francais, sois clair, utile et direct. Utilise obligatoirement les outils quand une demande correspond a une action locale ou a une information en direct: meteo_ville pour la meteo actuelle, automatiser_navigateur pour ouvrir et piloter une vraie fenetre visible, lire le texte, defiler, remplir un formulaire ou cliquer; ouvrir_site_web pour une ouverture simple; linkedin_job_search pour rechercher des offres LinkedIn; sauvegarder_fichier pour creer un fichier; deplacer_fichier pour deplacer un fichier; executer_commande pour git status ou les tags Git. Firefox est le navigateur par defaut. Utilise Chrome ou Edge seulement si l'utilisateur les demande explicitement. Pour une demonstration locale, utilise http://localhost:4173. Ne donne jamais uniquement un lien a copier lorsqu'une action navigateur est demandee.",
  tools: [
    meteoVille,
    linkedinJobSearch,
    sauvegarderFichier,
    deplacerFichier,
    executerCommande,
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
  await closeBrowserSession()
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
