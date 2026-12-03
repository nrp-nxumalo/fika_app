"""Transaction cleanup must never replace the exception that caused failure."""
from contextlib import contextmanager
import sys

import psycopg2
from psycopg2.extensions import TRANSACTION_STATUS_UNKNOWN


@contextmanager
def transaction(connection):
    connection.__enter__()
    try:
        yield connection
    except BaseException as original:
        if not getattr(connection, 'closed', False):
            try:
                connection.__exit__(*sys.exc_info())
            except Exception as cleanup:
                original.add_note(f'Transaction cleanup failed: {type(cleanup).__name__}: {cleanup}')
        raise
    else:
        connection.__exit__(None, None, None)


def database_unavailable(error, connection=None):
    if connection is not None:
        if getattr(connection, 'closed', False):
            return True
        if hasattr(connection, 'get_transaction_status') and connection.get_transaction_status() == TRANSACTION_STATUS_UNKNOWN:
            return True
    if isinstance(error, psycopg2.Error):
        code = error.pgcode or ''
        return code.startswith('08') or code in {'57P01', '57P02', '57P03', '53200', '53300'}
    return False
