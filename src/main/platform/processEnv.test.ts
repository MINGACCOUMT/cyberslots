import { describe, expect, it } from 'vitest';

import { pathEntriesFor } from './processEnv';

describe('pathEntriesFor', () => {
  it('Windows：按 ; 切分，兼容 Path / PATH，并去引号/空白/空项', () => {
    expect(pathEntriesFor({ Path: ' "C:\\Program Files\\nodejs" ;C:\\Tools;; ' }, 'win32')).toEqual([
      'C:\\Program Files\\nodejs',
      'C:\\Tools',
    ]);
    expect(pathEntriesFor({ PATH: 'C:\\A;C:\\B' }, 'win32')).toEqual(['C:\\A', 'C:\\B']);
    // Path 优先于 PATH（环境里两种拼写同时存在时的稳定口径）
    expect(pathEntriesFor({ Path: 'C:\\FromPath', PATH: 'C:\\FromUpper' }, 'win32')).toEqual(['C:\\FromPath']);
  });

  it('POSIX：按 : 切分，反斜杠是普通字符', () => {
    expect(pathEntriesFor({ PATH: '/usr/local/bin:/usr/bin:: ' }, 'linux')).toEqual([
      '/usr/local/bin',
      '/usr/bin',
    ]);
    expect(pathEntriesFor({ PATH: '/opt/back\\slash:/usr/bin' }, 'linux')).toEqual([
      '/opt/back\\slash',
      '/usr/bin',
    ]);
  });

  it('Windows：展开条目里的 %VAR% 引用（REG_SZ 用户 PATH 的字面量），未知变量保留原样', () => {
    const env = {
      Path: '%LOCALAPPDATA%\\agy\\bin;%APPDATA%\\npm;"%USERPROFILE%\\.local\\bin";%CS_NOT_SET%\\bin;%localappdata%\\dup',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\alice',
    };
    expect(pathEntriesFor(env, 'win32')).toEqual([
      'C:\\Users\\alice\\AppData\\Local\\agy\\bin',
      'C:\\Users\\alice\\AppData\\Roaming\\npm',
      'C:\\Users\\alice\\.local\\bin',
      '%CS_NOT_SET%\\bin',
      'C:\\Users\\alice\\AppData\\Local\\dup',
    ]);
  });

  it('POSIX：% 是普通文件名字符，不展开', () => {
    expect(pathEntriesFor({ PATH: '/opt/%HOME%/bin', HOME: '/home/alice' }, 'linux')).toEqual(['/opt/%HOME%/bin']);
  });

  it('空环境返回空数组', () => {
    expect(pathEntriesFor({}, 'linux')).toEqual([]);
    expect(pathEntriesFor({ PATH: '  ;; ' }, 'win32')).toEqual([]);
  });
});
