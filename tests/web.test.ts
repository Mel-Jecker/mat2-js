import { describe, expect, it } from 'vitest';
import { clean, inspect, InvalidFileError } from '../src/index';
import { cleaned, file, fixture, read, textOf } from './helpers';

const html = async (content: string, name = 'a.html') => (await cleaned(file(name, content))).text();
const css = async (content: string) => (await cleaned(file('a.css', content))).text();
const svg = async (content: string) => (await cleaned(file('a.svg', content))).text();

describe('HTML', () => {
  // From mat2
  it.each([
    ['<title><title><pouet/><meta/></title></title><test/>', '<title></title><test/>'],
    ['<test><title>Some<b>metadata</b><br/></title></test>', '<test><title></title></test>'],
    ['<meta><meta/><!----><!-- test--></meta>', ''],
  ])('cleans %s', async (input, expected) => {
    expect(await html(input)).toBe(expected);
  });

  it.each(['<open>but not</closed>', '<doctitle><br/></doctitle><br/><notclosed>', '<script>alert(1)', '</b>'])('refuses %s', async (input) => {
    await expect(clean(file('a.html', input))).rejects.toThrow(InvalidFileError);
  });

  it('handles weird quotes', async () => {
    const input = `${textOf(read('dirty.html'))}<meta name='this" is="weird"/>'>`;
    expect((await inspect(await cleaned(file('a.html', input)))).metadata).toEqual({});
  });

  it('keeps pages working', async () => {
    const input = '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="author" content="Bob">'
      + '<style>/* Bob */ a > b { color: red }</style><script>if (a && b < 2) x("</p>")</script></head>'
      + '<body><p>One<p>Two<br><img src=a.jpg alt="a > b"><ul><li>1<li>2</ul>&amp; &lt;</body></html>';
    const out = await html(input);
    expect(out).toBe('<!DOCTYPE html>\n<html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width"/>'
      + '<style> a > b { color: red }</style><script>if (a && b < 2) x("</p>")</script></head>'
      + '<body><p>One<p>Two<br><img src=a.jpg alt="a > b"><ul><li>1<li>2</ul>&amp; &lt;</body></html>');
  });

  it('removes structured data', async () => {
    const input = file('a.html', '<p>a</p><script type="application/ld+json">{"author":"Bob"}</script><p>b</p>');
    expect((await inspect(input)).metadata).toEqual({ 'JSON-LD': '{"author":"Bob"}' });
    expect(await (await cleaned(input)).text()).toBe('<p>a</p><p>b</p>');
  });

  it('converts to UTF-8', async () => {
    const input = Buffer.from('<meta charset="iso-8859-1"><p>\xe9t\xe9</p>', 'latin1');
    expect(await (await cleaned(file('a.html', input))).text()).toBe('<meta charset="utf-8"/><p>été</p>');
  });

  it('cleans embedded images', async () => {
    const uri = `data:image/jpeg;base64,${Buffer.from(read('rotated.jpg')).toString('base64')}`;
    for (const input of [file('a.html', `<img src="${uri}">`), file('a.css', `a { background: url(${uri}) }`), file('a.svg', `<svg xmlns="http://www.w3.org/2000/svg"><image href="${uri}"/></svg>`)]) {
      expect((await inspect(input)).metadata).toMatchObject({ 'Embedded image 1': { Make: 'Apple' } });
      const out = await cleaned(input);
      expect((await inspect(out)).metadata).toEqual({});
      expect(await out.text()).toContain('data:image/jpeg;base64,/9j/');
    }
  });
});

it('only removes actual CSS comments', async () => {
  expect(await css('a{b:c}/* x */d{content:"/* no */";e:url(http://a.b/*c)}/* unclosed')).toBe('a{b:c}d{content:"/* no */";e:url(http://a.b/*c)}');
});

describe('SVG', () => {
  it('only keeps the drawing', async () => {
    const out = await svg(`<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY ai "http://ns.adobe.com/x">]><!-- Bob -->
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:i="&ai;" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" inkscape:version="1" i:x="1" viewBox="0 0 1 1">
      <title>Bob</title><metadata><a/></metadata><defs><path id="p" d="M0 0"/></defs><i:pgf>Bob</i:pgf>
      <use xlink:href="#p" style="fill:red;-inkscape-stroke:none" data-name="Bob"/><style>/* Bob */ a{}</style><text>A <tspan>B</tspan></text></svg>`);
    expect(out).toContain('<use style="fill:red" xlink:href="#p"/>');
    expect(out).toContain('<path d="M0 0" id="p"/>');
    expect(out).toContain('<text>A <tspan>B</tspan></text>');
    expect(out).toContain('viewBox="0 0 1 1"');
    expect(out).not.toMatch(/Bob|inkscape|adobe|metadata|title|ENTITY/);
  });

  it('refuses entity bombs, and files that are not SVG', async () => {
    const bomb = `<!DOCTYPE svg [<!ENTITY a "${'x'.repeat(1000)}">${'bcdefg'.split('').map((c, i) => `<!ENTITY ${c} "${`&${'abcdef'[i]};`.repeat(100)}">`).join('')}]><svg xmlns="http://www.w3.org/2000/svg">&g;</svg>`;
    await expect(clean(file('a.svg', bomb))).rejects.toThrow(InvalidFileError);
    await expect(clean(fixture('weird.svg'))).rejects.toThrow(InvalidFileError);
  });
});

it('keeps the hash of torrents', async () => {
  const info = 'd6:lengthi1e4:name1:b1:ai2ee'; // keys aren't sorted
  const out = await cleaned(file('a.torrent', `d10:created by3:Bob8:announce3:url4:info${info}e`));
  expect(await out.text()).toBe(`d8:announce3:url4:info${info}e`);
});

it('keeps binary PPM files intact', async () => {
  const data = Buffer.concat([Buffer.from('P6\n# Bob\n2 1\n255\n'), Buffer.from([0x23, 10, 13, 32, 0, 255])]);
  const out = Buffer.from(await (await cleaned(file('a.ppm', data))).arrayBuffer());
  expect(out.toString('latin1')).toBe('P6\n2 1\n255\n#\n\r \0\xff');
});
