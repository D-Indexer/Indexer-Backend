/**
 * Re-exports the shared pg Pool and query helpers so that any module that
 * needs database access can import from `../db` instead of `../db/client`
 * directly. This is the single import point for database access across the
 * codebase, making it straightforward to swap the client in tests.
 */

export { default as pool } from './client';
export { default } from './client';
