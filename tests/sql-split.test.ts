import { describe, expect, test } from 'bun:test'
import { mayHaveMultipleStatements, splitStatements, stripLeadingComments } from '../src/bindings/sql-split'

describe('splitStatements', () => {
	test('splits on semicolons outside literals and comments, keeping the comments', () => {
		expect(splitStatements('SELECT \'a;b\'; -- x;y\nSELECT "c;d"; /* ; */ SELECT 3')).toEqual([
			"SELECT 'a;b'",
			'-- x;y\nSELECT "c;d"',
			'/* ; */ SELECT 3',
		])
	})

	test('keeps comments and whitespace inside a statement verbatim', () => {
		const create = "CREATE TABLE t ( -- a; b\n\tid INTEGER, /* c; 'd */\n\tname TEXT -- 'e\n)"
		expect(splitStatements(`${create};\nSELECT 1`)).toEqual([create, 'SELECT 1'])
	})

	test('comment-only parts yield no statement', () => {
		expect(splitStatements('SELECT 1; -- done\n/* end; */\n')).toEqual(['SELECT 1'])
		expect(splitStatements('-- only; a comment')).toEqual([])
		expect(splitStatements('SELECT 1; /* unterminated; comment')).toEqual(['SELECT 1'])
	})

	test('keeps backtick and bracket quoted names intact', () => {
		expect(splitStatements('SELECT 1 AS `a;b`; SELECT 2 AS [c;d]')).toEqual(['SELECT 1 AS `a;b`', 'SELECT 2 AS [c;d]'])
	})

	test('keeps a trigger body together, including CASE … END inside it', () => {
		const trigger = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET x = CASE WHEN new.y THEN 1 ELSE 0 END; INSERT INTO log VALUES (1); END'
		expect(splitStatements(`${trigger}; SELECT 1`)).toEqual([trigger, 'SELECT 1'])
	})

	test('an END inside a literal does not close a trigger', () => {
		const trigger = "CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('END'); END"
		expect(splitStatements(`${trigger};SELECT 1`)).toEqual([trigger, 'SELECT 1'])
	})
})

describe('mayHaveMultipleStatements', () => {
	test('a single statement, with or without trailing semicolons, is not multi', () => {
		expect(mayHaveMultipleStatements('SELECT 1')).toBe(false)
		expect(mayHaveMultipleStatements('SELECT 1;  ;\n')).toBe(false)
	})

	test('anything after a semicolon makes it a candidate', () => {
		expect(mayHaveMultipleStatements('SELECT 1; SELECT 2')).toBe(true)
	})
})

describe('stripLeadingComments', () => {
	test('drops whitespace and comments before the first token only', () => {
		expect(stripLeadingComments('  -- a\n/* b */ SELECT 1 -- c')).toBe('SELECT 1 -- c')
		expect(stripLeadingComments("SELECT '--'")).toBe("SELECT '--'")
	})
})
