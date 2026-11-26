import type { Diagnostic, EdgeRow, SymbolRow } from '../types';
import type { ModuleIndex } from './modules';
import type { PyNode } from './syntax';

/** What a Python name or expression stands for, as far as static reading can tell. */
export type PyValue =
  | { k: 'module'; path: string }
  | { k: 'symbol'; sym: SymbolRow; inferred?: boolean }
  | { k: 'instance'; cls: SymbolRow; inferred?: boolean }
  | { k: 'external'; pkg: string; spec: string; stdlib: boolean }
  | { k: 'param'; name: string }
  | { k: 'builtin'; name: string }
  | { k: 'broken'; path: string }
  | { k: 'unknown' };

/** A binding is either a value, or something resolved on first use (forward references, cross-file imports). */
export type PyBinding =
  PyValue | { k: 'lazy-import'; path: string; name: string } | { k: 'expr'; node: PyNode; scope: PyScope };

export interface PyScope {
  kind: 'module' | 'class' | 'function';
  names: Map<string, PyBinding>;
  parent: PyScope | null;
  /** Files whose public names are visible through `from x import *`. */
  stars: string[];
  /** The file this scope belongs to. */
  path: string;
}

export interface PyFile {
  path: string;
  root: PyNode;
  module: PyScope;
  /** Function and class scopes by the start index of their definition node. */
  scopes: Map<number, PyScope>;
  /** The symbol for a function/class definition node, by start index. */
  defs: Map<number, SymbolRow>;
}

export interface PyCtx {
  index: ModuleIndex;
  files: Map<string, PyFile>;
  broken: Set<string>;
  symbols: SymbolRow[];
  edges: EdgeRow[];
  diagnostics: Diagnostic[];
  /** Methods (and nested classes) of each class by name. */
  members: Map<SymbolRow, Map<string, SymbolRow>>;
  /** Base-class expressions of each class, evaluated lazily. */
  bases: Map<SymbolRow, { nodes: PyNode[]; scope: PyScope }>;
  /** `self.x = …` assignments per class (instance attributes). */
  attrs: Map<SymbolRow, Map<string, PyBinding>>;
  /** The class that owns each method. */
  ownerClass: Map<SymbolRow, SymbolRow>;
  /** The definition node of each function/class symbol. */
  nodeOf: Map<SymbolRow, PyNode>;
  unresolvedCount: Map<string, number>;
  maxUnresolved: number;
}

export const BUILTINS = new Set(
  (
    'abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex ' +
    'delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help ' +
    'hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open ord ' +
    'pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type ' +
    'vars zip __import__ NotImplemented Ellipsis BaseException Exception ArithmeticError AssertionError ' +
    'AttributeError EOFError ImportError ModuleNotFoundError IndexError KeyError KeyboardInterrupt LookupError ' +
    'MemoryError NameError NotImplementedError OSError OverflowError RecursionError RuntimeError StopIteration ' +
    'SyntaxError SystemExit TypeError UnboundLocalError UnicodeError ValueError ZeroDivisionError FileNotFoundError ' +
    'PermissionError TimeoutError ConnectionError DeprecationWarning UserWarning Warning __name__ __file__'
  ).split(' '),
);

/**
 * Methods of built-in types (list.append, dict.get, str.split …). A call like `items.append(x)` on a value of
 * unknown type is almost always one of these, so it is not reported as an unresolved repository call.
 */
export const COMMON_METHODS = new Set(
  (
    'append extend insert remove pop clear index count sort reverse copy get items keys values update setdefault ' +
    'popitem add discard union intersection difference split rsplit strip lstrip rstrip join format lower upper ' +
    'title capitalize replace startswith endswith find rfind encode decode isdigit isalpha isalnum zfill ljust ' +
    'rjust splitlines read write readline readlines close seek flush'
  ).split(' '),
);
