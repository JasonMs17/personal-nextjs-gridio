import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'

const VALID_TYPES = ['income', 'expense', 'transfer'] as const

type TransactionType = (typeof VALID_TYPES)[number]

const parseDateOnly = (dateStr: string) => {
  const date = new Date(dateStr)
  if (Number.isNaN(date.getTime())) return null
  return new Date(date.toISOString().split('T')[0])
}

type BalanceFields = {
  type: string
  accountId: string
  toAccountId: string | null
  amount: Prisma.Decimal
}

// What a saved transaction did to each account's balance
const balanceEffects = (t: BalanceFields): [string, Prisma.Decimal][] => {
  if (t.type === 'income') return [[t.accountId, t.amount]]
  if (t.type === 'expense') return [[t.accountId, t.amount.negated()]]
  return t.toAccountId
    ? [[t.accountId, t.amount.negated()], [t.toAccountId, t.amount]]
    : [[t.accountId, t.amount.negated()]]
}

// Net change per account when `before` is undone and `after` is applied
const balanceChanges = (before: BalanceFields, after: BalanceFields) => {
  const changes = new Map<string, Prisma.Decimal>()
  const add = (accountId: string, amount: Prisma.Decimal) =>
    changes.set(accountId, (changes.get(accountId) ?? new Prisma.Decimal(0)).plus(amount))

  balanceEffects(before).forEach(([accountId, amount]) => add(accountId, amount.negated()))
  balanceEffects(after).forEach(([accountId, amount]) => add(accountId, amount))

  // Fixed order so two simultaneous edits can't deadlock on the same accounts
  return [...changes].filter(([, amount]) => !amount.isZero()).sort(([a], [b]) => (a < b ? -1 : 1))
}

// PUT /api/budget/transactions/[id] - update transaction
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const body = await request.json()
    const { accountId, toAccountId, categoryId, type, amount, description, transactionDate, exclude } = body

    // Prepare update data
    const updateData: any = {}

    if (accountId !== undefined) {
      updateData.accountId = accountId
    }
    if (toAccountId !== undefined) {
      updateData.toAccountId = toAccountId
    }
    if (categoryId !== undefined) {
      updateData.categoryId = categoryId
    }
    if (type !== undefined) {
      if (!VALID_TYPES.includes(type)) {
        return NextResponse.json(
          { error: "type must be 'income', 'expense', or 'transfer'" },
          { status: 400 }
        )
      }
      updateData.type = type
    }
    if (amount !== undefined) {
      const numAmount = Number(amount)
      if (Number.isNaN(numAmount) || numAmount <= 0) {
        return NextResponse.json(
          { error: 'amount must be a positive number' },
          { status: 400 }
        )
      }
      updateData.amount = numAmount
    }
    if (description !== undefined) {
      updateData.description = description || null
    }
    if (transactionDate !== undefined) {
      const date = parseDateOnly(transactionDate)
      if (!date) {
        return NextResponse.json(
          { error: 'invalid transactionDate' },
          { status: 400 }
        )
      }
      updateData.transactionDate = date
    }
    if (exclude !== undefined) {
      updateData.exclude = exclude
    }

    const result = await prisma.$transaction(async (tx) => {
      // Lock the row so a simultaneous edit can't undo the same old amount twice
      await tx.$queryRaw`SELECT id FROM budget_transactions WHERE id = ${id} FOR UPDATE`
      const existing = await tx.budgetTransaction.findUnique({ where: { id } })
      if (!existing) return { error: 'Transaction not found', status: 404 }

      const finalType = updateData.type ?? existing.type
      if (finalType === 'transfer') {
        const from = updateData.accountId ?? existing.accountId
        const to = updateData.toAccountId ?? existing.toAccountId
        if (!to) return { error: 'toAccountId is required for transfer type', status: 400 }
        if (from === to) return { error: 'Cannot transfer to the same account', status: 400 }
        updateData.toAccountId = to
        updateData.categoryId = null
      } else {
        updateData.toAccountId = null
      }

      const saved = await tx.budgetTransaction.update({ where: { id }, data: updateData })
      for (const [accountId, change] of balanceChanges(existing, saved)) {
        await tx.account.update({
          where: { id: accountId },
          data: { balance: { increment: change } }
        })
      }

      const updated = await tx.budgetTransaction.findUniqueOrThrow({
        where: { id },
        include: { account: true, toAccount: true, category: true }
      })
      return { updated }
    })

    if ('error' in result) {
      return NextResponse.json({ error: result.error }, { status: result.status })
    }

    const { updated } = result
    return NextResponse.json({
      ...updated,
      amount: Number(updated.amount),
      account: { ...updated.account, balance: Number(updated.account.balance) },
      toAccount: updated.toAccount ? { ...updated.toAccount, balance: Number(updated.toAccount.balance) } : null
    })
  } catch (error) {
    console.error('Error updating budget transaction:', error)
    return NextResponse.json(
      { error: 'Failed to update transaction' },
      { status: 500 }
    )
  }
}

// DELETE /api/budget/transactions/[id]
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params

    const transaction = await prisma.budgetTransaction.findUnique({
      where: { id },
      include: { account: true, toAccount: true }
    })

    if (!transaction) {
      return NextResponse.json(
        { error: 'Transaction not found' },
        { status: 404 }
      )
    }

    const amount = Number(transaction.amount)

    // Revert balance changes
    const updates: any[] = [
      prisma.budgetTransaction.delete({ where: { id } }),
      // Revert from account
      prisma.account.update({
        where: { id: transaction.accountId },
        data: {
          balance: {
            increment:
              transaction.type === 'income'
                ? -amount
                : transaction.type === 'expense'
                  ? amount
                  : transaction.type === 'transfer'
                    ? amount
                    : 0
          }
        }
      })
    ]

    // Add revert to account if transfer
    if (transaction.toAccountId) {
      updates.push(
        prisma.account.update({
          where: { id: transaction.toAccountId },
          data: {
            balance: { decrement: amount }
          }
        })
      )
    }

    await prisma.$transaction(updates)

    return NextResponse.json({ success: true }, { status: 200 })
  } catch (error) {
    console.error('Error deleting budget transaction:', error)
    return NextResponse.json(
      { error: 'Failed to delete transaction' },
      { status: 500 }
    )
  }
}
