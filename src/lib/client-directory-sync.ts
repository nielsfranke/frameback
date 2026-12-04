import { prisma } from './db'
import { logError } from './logging'
import { nameKey } from './clients'

async function findOrCreateCompany(rawName: string): Promise<{ id: string } | null> {
  const trimmedName = rawName.trim()
  if (!trimmedName) return null
  const targetKey = nameKey(trimmedName)

  const existing = await prisma.clientCompany.findMany({
    select: { id: true, name: true },
  })
  const matched = existing.find((c) => nameKey(c.name) === targetKey)
  if (matched) return { id: matched.id }

  try {
    return await prisma.clientCompany.create({
      data: { name: trimmedName },
      select: { id: true },
    })
  } catch (err: any) {
    // Handle concurrent create race (P2002 unique violation)
    if (err?.code === 'P2002') {
      const retry = await prisma.clientCompany.findUnique({
        where: { name: trimmedName },
        select: { id: true },
      })
      if (retry) return retry
    }
    throw err
  }
}

/**
 * Sync a recipient to the client directory
 * - Links to existing company or creates one ONLY when the project has an explicit companyName
 * - Creates contact if it doesn't exist in the company (case-insensitive match)
 * - Links project to company if not already linked
 */
export async function syncRecipientToDirectory(
  projectId: string,
  recipientName: string | null,
  recipientEmail: string | null
): Promise<void> {
  const trimmedName = recipientName?.trim()
  if (!trimmedName) return
  const normalizedEmail = recipientEmail?.trim().toLowerCase() || null

  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        companyName: true,
        clientCompanyId: true,
      },
    })

    if (!project) return

    let companyId = project.clientCompanyId
    if (!companyId) {
      // Only create a ClientCompany from an explicit companyName — never turn a person's name into a company
      const companyName = project.companyName?.trim()
      if (!companyName) return
      const company = await findOrCreateCompany(companyName)
      if (!company) return
      companyId = company.id
    }

    const existingContact = await prisma.clientContact.findFirst({
      where: {
        companyId,
        OR: [
          ...(normalizedEmail ? [{ email: { equals: normalizedEmail, mode: 'insensitive' as const } }] : []),
          { name: { equals: trimmedName, mode: 'insensitive' as const } },
        ],
      },
    })

    if (!existingContact) {
      await prisma.clientContact.create({
        data: {
          companyId,
          name: trimmedName,
          email: normalizedEmail,
        },
      })
    } else if (normalizedEmail && !existingContact.email) {
      await prisma.clientContact.update({
        where: { id: existingContact.id },
        data: { email: normalizedEmail },
      })
    }

    if (!project.clientCompanyId) {
      await prisma.project.updateMany({
        where: { id: projectId, clientCompanyId: null },
        data: { clientCompanyId: companyId },
      })
    }
  } catch (error) {
    // Log but don't throw - this is a background sync operation
    logError('[ClientSync] Failed to sync recipient to directory:', error)
  }
}

/**
 * Sync project company name to client directory and link the project if unlinked.
 * Called when project companyName is updated.
 */
export async function syncCompanyToDirectory(
  projectId: string,
  companyName: string | null
): Promise<string | null> {
  if (!companyName?.trim()) return null

  try {
    const company = await findOrCreateCompany(companyName)
    if (!company) return null

    if (projectId) {
      await prisma.project.updateMany({
        where: { id: projectId, clientCompanyId: null },
        data: { clientCompanyId: company.id },
      })
    }

    return company.id
  } catch (error) {
    logError('[ClientSync] Failed to sync company to directory:', error)
    return null
  }
}
