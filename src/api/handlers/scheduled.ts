import { parseCron } from '../../bindings/scheduled'
import type { HandlerContext, OkResponse } from '../types'
import { getAllConfigs } from '../types'

export interface ScheduledTrigger {
	expression: string
	description: string
	/** Why Cloudflare would refuse the expression; null when it is valid. */
	error: string | null
	workerName: string | null
}

function describeTrigger(expression: string, workerName: string | null): ScheduledTrigger {
	let error: string | null = null
	try {
		parseCron(expression)
	} catch (e) {
		error = e instanceof Error ? e.message : String(e)
	}
	return { expression, description: error === null ? cronToHuman(expression) : '', error, workerName }
}

export const handlers = {
	'scheduled.listTriggers'(_input: {}, ctx: HandlerContext): ScheduledTrigger[] {
		const triggers: ScheduledTrigger[] = []

		if (ctx.registry) {
			for (const [name, mgr] of ctx.registry.listManagers()) {
				for (const cron of mgr.config.triggers?.crons ?? []) {
					triggers.push(describeTrigger(cron, name))
				}
			}
		} else if (ctx.config) {
			for (const cron of ctx.config.triggers?.crons ?? []) {
				triggers.push(describeTrigger(cron, null))
			}
		}

		return triggers
	},

	async 'scheduled.trigger'({ cron, workerName }: { cron: string; workerName?: string | null }, ctx: HandlerContext): Promise<OkResponse> {
		// biome-ignore lint/suspicious/noImplicitAnyLet: type inferred from Generation assignment
		let gen
		if (workerName && ctx.registry) {
			const mgr = ctx.registry.listManagers().get(workerName)
			gen = mgr?.active
		} else {
			gen = ctx.manager?.active
		}
		if (!gen) throw new Error('No active generation')
		const res = await gen.callScheduled(cron)
		if (!res.ok) {
			const text = await res.text()
			throw new Error(text || `Scheduled handler failed with status ${res.status}`)
		}
		return { ok: true }
	},
}

const SPECIAL_DESCRIPTIONS: Record<string, string> = {
	'@daily': 'Every day at midnight UTC',
	'@midnight': 'Every day at midnight UTC',
	'@hourly': 'Every hour',
	'@weekly': 'Every week (Sunday midnight UTC)',
	'@monthly': 'First day of every month',
	'@yearly': 'First day of every year',
	'@annually': 'First day of every year',
}

const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const MONTH_NAMES: Record<string, string> = {
	'1': 'January',
	'2': 'February',
	'3': 'March',
	'4': 'April',
	'5': 'May',
	'6': 'June',
	'7': 'July',
	'8': 'August',
	'9': 'September',
	'10': 'October',
	'11': 'November',
	'12': 'December',
}

function formatTime(hour: string, minute: string): string {
	return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
}

/** The full name of a weekday given as 1-7 or SUN-SAT. */
function weekdayName(token: string): string {
	return DOW_NAMES.find((name, i) => token === String(i + 1) || token.toUpperCase() === name.slice(0, 3).toUpperCase()) ?? token
}

function formatDow(dow: string): string {
	const days = dow.split(',').map(part => part.split('-').map(weekdayName).join('-')).join(', ')
	if (days === 'Monday-Friday') return 'weekdays'
	if (['Sunday, Saturday', 'Saturday, Sunday', 'Saturday-Sunday'].includes(days)) return 'weekends'
	return days
}

function formatMonth(month: string): string {
	return month.split(',').map(m => MONTH_NAMES[m] ?? m).join(', ')
}

function everyStep(step: string, unit: string): string {
	return step === '1' ? `Every ${unit}` : `Every ${step} ${unit}s`
}

function cronToHuman(expression: string): string {
	const trimmed = expression.trim()
	const special = SPECIAL_DESCRIPTIONS[trimmed.toLowerCase()]
	if (special) return special

	const parts = trimmed.split(/\s+/)
	if (parts.length !== 5) return expression

	const [minute, hour, dom, month, dow] = parts

	if (minute === '*' && hour === '*' && dom === '*' && month === '*' && dow === '*') {
		return 'Every minute'
	}

	const allDates = dom === '*' && month === '*' && dow === '*'

	const hourStep = minute === '0' ? /^\*\/(\d+)$/.exec(hour!) : null
	const minuteStep = /^\*\/(\d+)$/.exec(minute!)

	// minute=0, hour=* → "Every hour"
	if (minute === '0' && hour === '*' && allDates) {
		return 'Every hour'
	}

	// minute=N, hour=* → "Every hour at minute N"
	if (minute !== '*' && !minuteStep && hour === '*' && allDates) {
		return `Every hour at minute ${minute}`
	}

	// Build description from time + date constraints
	const segments: string[] = []

	// Time part
	const clockTime = /^\d+$/.test(hour!) && /^\d+$/.test(minute!)
	if (hourStep) {
		segments.push(everyStep(hourStep[1]!, 'hour'))
	} else if (minuteStep) {
		segments.push(everyStep(minuteStep[1]!, 'minute') + (hour === '*' ? '' : ` of hour ${hour} UTC`))
	} else if (clockTime) {
		segments.push(`At ${formatTime(hour!, minute!)} UTC`)
	} else if (minute !== '*' && hour === '*') {
		segments.push(`At minute ${minute}`)
	} else if (hour !== '*' && minute === '*') {
		segments.push(`Every minute of hour ${hour} UTC`)
	} else {
		segments.push(minute === '*' ? 'Every minute' : `At minute ${minute} of hour ${hour} UTC`)
	}

	if (clockTime && allDates) segments.unshift('Every day')

	// Date constraints
	const days: string[] = []
	if (dom !== '*') days.push(`on day ${dom} of the month`)
	if (dow !== '*') days.push(`on ${formatDow(dow!)}`)
	if (days.length > 0) segments.push(days.join(' or '))
	if (month !== '*') segments.push(`in ${formatMonth(month!)}`)

	return segments.join(' ') || expression
}
