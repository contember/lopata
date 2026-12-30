import { persistError, startSpan } from '../tracing/span'

export interface ScheduledController {
	readonly scheduledTime: number
	readonly cron: string
	readonly type: 'scheduled'
	noRetry(): void
}

// A CronField matcher that can check a value, optionally with full date context
type CronFieldMatcher = (value: number, date: Date) => boolean

interface CronField {
	match: CronFieldMatcher
	/** The field is `*`: it does not restrict the date. */
	any: boolean
}

interface ParsedCron {
	expression: string
	minute: CronField
	hour: CronField
	dayOfMonth: CronField
	month: CronField
	dayOfWeek: CronField
}

/** Cloudflare counts weekdays from 1 = Sunday to 7 = Saturday, unlike crontab. */
const DAY_NAMES: Record<string, number> = {
	SUN: 1,
	MON: 2,
	TUE: 3,
	WED: 4,
	THU: 5,
	FRI: 6,
	SAT: 7,
}

const MONTH_NAMES: Record<string, number> = {
	JAN: 1,
	FEB: 2,
	MAR: 3,
	APR: 4,
	MAY: 5,
	JUN: 6,
	JUL: 7,
	AUG: 8,
	SEP: 9,
	OCT: 10,
	NOV: 11,
	DEC: 12,
}

const SPECIAL_CRONS: Record<string, string> = {
	'@daily': '0 0 * * *',
	'@midnight': '0 0 * * *',
	'@hourly': '0 * * * *',
	'@weekly': '0 0 * * SUN',
	'@monthly': '0 0 1 * *',
	'@yearly': '0 0 1 1 *',
	'@annually': '0 0 1 1 *',
}

/** The number a token stands for; NaN when it is neither a name nor a number. */
function tokenValue(token: string, names: Record<string, number> | null): number {
	return names?.[token.toUpperCase()] ?? (/^\d+$/.test(token) ? Number(token) : NaN)
}

function resolveWeekday(token: string): number {
	const day = tokenValue(token, DAY_NAMES)
	if (day >= 1 && day <= 7) return day
	throw new Error(
		`Invalid day of week "${token}" in a cron expression: Cloudflare counts weekdays from 1 = Sunday to 7 = Saturday and refuses 0. Names such as SUN or MON-FRI avoid the numbering.`,
	)
}

/** Get the last day of a given month (1-indexed) */
function lastDayOfMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** Get the day-of-week (1 = Sunday) for a given date */
function dayOfWeekFor(year: number, month: number, day: number): number {
	return new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 1
}

/** Find nearest weekday to the given day in the given month; null when the month has no such day */
function nearestWeekday(year: number, month: number, day: number): number | null {
	const lastDay = lastDayOfMonth(year, month)
	if (day > lastDay) return null
	const dow = dayOfWeekFor(year, month, day)
	if (dow >= 2 && dow <= 6) return day // already weekday
	if (dow === 7) {
		// Saturday → Friday or Monday
		return day > 1 ? day - 1 : day + 2
	}
	// Sunday → Monday or Friday
	return day < lastDay ? day + 1 : day - 2
}

/** Find the Nth occurrence of a weekday in a month (1-based N) */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): number | null {
	let count = 0
	const lastDay = lastDayOfMonth(year, month)
	for (let d = 1; d <= lastDay; d++) {
		if (dayOfWeekFor(year, month, d) === weekday) {
			count++
			if (count === n) return d
		}
	}
	return null // Nth occurrence doesn't exist
}

/** Find the last occurrence of a weekday in a month */
function lastWeekdayOfMonth(year: number, month: number, weekday: number): number {
	const lastDay = lastDayOfMonth(year, month)
	for (let d = lastDay; d >= 1; d--) {
		if (dayOfWeekFor(year, month, d) === weekday) return d
	}
	return lastDay // should never reach here
}

/** The values from `start` to `end`. Like Cloudflare's parser, a range that ends before its start wraps around: SAT-SUN, 22-2. */
function rangeValues(start: number, end: number, min: number, max: number): number[] {
	const values: number[] = []
	for (let i = start; i <= (start <= end ? end : max); i++) values.push(i)
	if (start > end) { for (let i = min; i <= end; i++) values.push(i) }
	return values
}

type FieldType = 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek'

function parseField(field: string, min: number, max: number, fieldType: FieldType, names: Record<string, number> | null = null): CronField {
	if (field === '*') {
		return { match: () => true, any: true }
	}

	// Collect matchers for each comma-separated part
	const matchers: CronFieldMatcher[] = []
	const resolve = fieldType === 'dayOfWeek' ? resolveWeekday : (token: string) => {
		const value = tokenValue(token, names)
		if (value >= min && value <= max) return value
		throw new Error(`Invalid value "${token}" in a cron expression: expected ${min} to ${max}`)
	}

	for (const [index, part] of field.split(',').entries()) {
		// LW — last weekday of month (day-of-month field only)
		if (fieldType === 'dayOfMonth' && part.toUpperCase() === 'LW') {
			matchers.push((_value, date) => {
				const year = date.getUTCFullYear()
				const month = date.getUTCMonth() + 1
				const last = lastDayOfMonth(year, month)
				const dow = dayOfWeekFor(year, month, last)
				let lw: number
				if (dow === 1) lw = last - 2 // Sun → Fri
				else if (dow === 7) lw = last - 1 // Sat → Fri
				else lw = last
				return date.getUTCDate() === lw
			})
			continue
		}

		// L in day-of-month — last day of month
		if (fieldType === 'dayOfMonth' && part.toUpperCase() === 'L') {
			matchers.push((_value, date) => {
				return date.getUTCDate() === lastDayOfMonth(date.getUTCFullYear(), date.getUTCMonth() + 1)
			})
			continue
		}

		// L-3 and L-3W in day-of-month — that many days before the last one, or the weekday nearest to it
		if (fieldType === 'dayOfMonth') {
			const offsetMatch = part.match(/^L-(\d+)(W?)$/i)
			if (offsetMatch) {
				const offset = Number(offsetMatch[1])
				if (offset < 1 || offset > 30) throw new Error(`Invalid offset "${part}" in a cron expression: expected 1 to 30`)
				matchers.push((_value, date) => {
					const year = date.getUTCFullYear()
					const month = date.getUTCMonth() + 1
					const target = lastDayOfMonth(year, month) - offset
					if (target < 1) return false
					return date.getUTCDate() === (offsetMatch[2] ? nearestWeekday(year, month, target) : target)
				})
				continue
			}
		}

		// W in day-of-month — nearest weekday (e.g. 15W)
		if (fieldType === 'dayOfMonth') {
			const wMatch = part.match(/^(\d+)W$/i)
			if (wMatch) {
				const targetDay = resolve(wMatch[1]!)
				matchers.push((_value, date) => {
					return date.getUTCDate() === nearestWeekday(date.getUTCFullYear(), date.getUTCMonth() + 1, targetDay)
				})
				continue
			}
		}

		// # in day-of-week — Nth occurrence (e.g. 3#3 = 3rd Tuesday)
		if (fieldType === 'dayOfWeek') {
			const hashMatch = part.match(/^([a-zA-Z0-9]+)#(\d+)$/)
			if (hashMatch) {
				const weekday = resolve(hashMatch[1]!)
				const n = parseInt(hashMatch[2]!, 10)
				if (n < 1 || n > 5) throw new Error(`Invalid occurrence "${part}" in a cron expression: expected #1 to #5`)
				matchers.push((_value, date) => {
					const nth = nthWeekdayOfMonth(date.getUTCFullYear(), date.getUTCMonth() + 1, weekday, n)
					return nth !== null && date.getUTCDate() === nth
				})
				continue
			}
		}

		// L in day-of-week — last occurrence of that weekday (e.g. 6L or FRIL)
		if (fieldType === 'dayOfWeek') {
			const lMatch = part.match(/^([a-zA-Z0-9]+)L$/i)
			if (lMatch) {
				const weekday = resolve(lMatch[1]!)
				matchers.push((_value, date) => {
					const last = lastWeekdayOfMonth(date.getUTCFullYear(), date.getUTCMonth() + 1, weekday)
					return date.getUTCDate() === last
				})
				continue
			}
		}

		// L alone in day-of-week — Saturday
		if (fieldType === 'dayOfWeek' && part.toUpperCase() === 'L') {
			matchers.push((value) => value === DAY_NAMES.SAT)
			continue
		}

		// Step: */2, 1-5/2 or 3/2 (from 3 to the end of the field)
		const stepMatch = part.match(/^(?:\*|([a-zA-Z0-9]+)(?:-([a-zA-Z0-9]+))?)\/(\d+)$/)
		if (stepMatch) {
			const step = parseInt(stepMatch[3]!, 10)
			if (step < 1 || step > max - min) throw new Error(`Invalid step "${part}" in a cron expression: expected 1 to ${max - min}`)
			const start = stepMatch[1] === undefined ? min : resolve(stepMatch[1])
			const end = stepMatch[2] === undefined ? max : resolve(stepMatch[2])
			const values = rangeValues(start, end, min, max).filter((_, i) => i % step === 0)
			matchers.push((value) => values.includes(value))
			continue
		}

		// Range: 1-5
		const rangeMatch = part.match(/^([a-zA-Z0-9]+)-([a-zA-Z0-9]+)$/)
		if (rangeMatch) {
			const start = resolve(rangeMatch[1]!)
			const end = resolve(rangeMatch[2]!)
			const values = rangeValues(start, end, min, max)
			matchers.push((value) => values.includes(value))
			continue
		}

		// Single value; as in Cloudflare's parser, a `*` later in a list stands for the first value of the field
		const val = part === '*' && index > 0 ? min : resolve(part)
		matchers.push((value) => value === val)
	}

	return {
		match: (value, date) => matchers.some(m => m(value, date)),
		any: false,
	}
}

export function parseCron(expression: string): ParsedCron {
	const trimmed = expression.trim()

	// Handle special cron strings
	const special = SPECIAL_CRONS[trimmed.toLowerCase()]
	if (special) {
		const parsed = parseCron(special)
		parsed.expression = trimmed
		return parsed
	}

	const parts = trimmed.split(/\s+/)
	if (parts.length !== 5) {
		throw new Error(`Invalid cron expression: "${expression}" (expected 5 fields)`)
	}

	return {
		expression: trimmed,
		minute: parseField(parts[0]!, 0, 59, 'minute'),
		hour: parseField(parts[1]!, 0, 23, 'hour'),
		dayOfMonth: parseField(parts[2]!, 1, 31, 'dayOfMonth'),
		month: parseField(parts[3]!, 1, 12, 'month', MONTH_NAMES),
		dayOfWeek: parseField(parts[4]!, 1, 7, 'dayOfWeek'),
	}
}

/** Cloudflare runs every schedule in UTC, whatever the time zone of this machine. */
export function cronMatchesDate(cron: ParsedCron, date: Date): boolean {
	return (
		cron.minute.match(date.getUTCMinutes(), date)
		&& cron.hour.match(date.getUTCHours(), date)
		&& cron.month.match(date.getUTCMonth() + 1, date)
		&& dayMatches(cron, date)
	)
}

/** As in Cloudflare's parser, a day of month and a day of week given together match a day that fits either of them. */
function dayMatches({ dayOfMonth, dayOfWeek }: ParsedCron, date: Date): boolean {
	const inMonth = dayOfMonth.match(date.getUTCDate(), date)
	const inWeek = dayOfWeek.match(date.getUTCDay() + 1, date)
	return dayOfMonth.any || dayOfWeek.any ? inMonth && inWeek : inMonth || inWeek
}

export function createScheduledController(cron: string, scheduledTime: number): ScheduledController {
	return {
		scheduledTime,
		cron,
		type: 'scheduled',
		noRetry() {},
	}
}

/**
 * Generic cron timer. `invoke` is called with the matched expression and the
 * tick time; the caller decides how to dispatch (in-process handler vs RPC).
 */
export function startCronTimer(
	crons: string[],
	invoke: (cronExpr: string, now: Date) => Promise<unknown>,
	workerName?: string,
	/**
	 * Per-cron last-fired-minute dedup state, keyed by cron expression. Pass a map
	 * OWNED BY THE GENERATION MANAGER (not per-generation) so it survives reloads:
	 * a fresh per-generation map would start empty and re-fire a cron for a minute
	 * the previous generation already handled — for `* * * * *` that's nearly every
	 * save. Defaults to a local map for standalone callers/tests.
	 */
	lastFiredMinute: Map<string, number> = new Map(),
): NodeJS.Timer {
	const parsed = crons.map(parseCron)

	// Poll a few times per minute and fire each cron at most once per matching
	// wall-clock minute. `setInterval` is NOT minute-aligned (it fires relative
	// to creation, and HMR reload resets that phase), so a once-per-60s check
	// could drift past a matching minute or land on it twice. Polling at 15s +
	// per-minute dedup makes firing robust to that drift.
	return setInterval(() => {
		const now = new Date()
		const minuteKey = Math.floor(now.getTime() / 60_000)
		parsed.forEach((cron) => {
			if (!cronMatchesDate(cron, now)) return
			if (lastFiredMinute.get(cron.expression) === minuteKey) return
			lastFiredMinute.set(cron.expression, minuteKey)
			console.log(`[lopata] Cron triggered: ${cron.expression}`)
			startSpan({
				name: 'scheduled',
				kind: 'server',
				attributes: { cron: cron.expression },
				workerName,
			}, () => invoke(cron.expression, now)).catch((err) => {
				console.error(`[lopata] Scheduled handler error (${cron.expression}):`, err)
				persistError(err, 'scheduled', workerName)
			})
		})
	}, 15_000)
}
