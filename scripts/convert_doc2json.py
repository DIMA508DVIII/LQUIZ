#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
convert_doc2json.py — конвертер DOCX-пакета вопросов (например «Балканский
(а)синхрон», Turnir Balkan-2.docx) в JSON для LQUIZ (формат questions_*.json:
id, text, answer, commentary, а для вопросов с картинкой — image/media_kind/
needs_media).

Сделан на основе qstns/convert_balkan.py (разбор блоков «Вопрос N»,
Ответ/Зачёт/Комментарий/Источник/Автор), но читает сам .docx, а не
промежуточный Markdown: Word-разметка (runs, hyperlinks, картинки) не теряется.
Внешние зависимости не нужны — только стандартная библиотека Python 3
(zipfile + xml.etree.ElementTree).

Что делает:
  * разбивает документ на блоки по абзацам-заголовкам «Вопрос N.»;
  * вопрос — абзацы до «Ответ:»/«Ответы:»; текстовая раздатка остаётся
    в виде *[Раздаточный материал:* … *]*;
  * ответ — «Ответ:»/«Ответы:» + «Зачёт:»/«Зачет:» (зачёт остаётся в answer
    отдельной строкой, движок сам разберёт его в accepted_answers);
  * комментарий — «Комментарий:» + «Источник(и)» + «Автор:»;
  * картинки вопросов (раздатка) вынимаются из word/media в файлы
    (по умолчанию qstns/qsns_pics/inline_<sha1>.<ext>) и подставляются в
    поле image — как это делает миграция банка; обёртка «Раздаточный
    материал» при этом снимается, подпись внутри (если есть) остаётся.
    Флаг --embed-images встраивает картинки в текст как data:image/...;base64
    (старый формат convert_balkan.py, удобен для автономного JSON).
  * картинки из комментария без --embed-images пропускаются (иллюстрации,
    для ответа не нужны; так же их убирает чистка банка);
  * служебные заголовки между турами («Тур 2», «Редактор», «Тестеры»)
    в предыдущий вопрос не попадают.

Запуск:
    python3 scripts/convert_doc2json.py "/mnt/g/4GK/Turnir Balkan-2.docx" \
        -o questions_BALKAN_2.json
По умолчанию JSON пишется в questions_BALKAN_2.json текущего каталога
(имя даёт package_id = BALKAN_2 в import_bank.ts), а картинки — в
qstns/qsns_pics (каталог можно изменить через --media-dir).
"""

import argparse
import base64
import hashlib
import json
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Dict, List, Optional

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
V_NS = 'urn:schemas-microsoft-com:vml'
O_NS = 'urn:schemas-microsoft-com:office:office'
REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

QUESTION_RE = re.compile(r'^\s*Вопрос\s*№?\s*(\d+)\s*[.:]?\s*(.*)$', re.DOTALL)
NUMERIC_HEADER_RE = re.compile(r'^\s*(\d+)\s*[.)]\s*(.*)$', re.DOTALL)
SECTION_HEADING_RE = re.compile(
    r'^\s*(?:Тур\s+(?:\d+|[а-яё]+)\b|'
    r'(?:Первый|Второй|Третий|Четвёртый|Четвертый|Пятый|Шестой|Седьмой)\s+тур\b|'
    r'Редактор[ыа]?\b|Тестер[ыа]?\b)',
    re.IGNORECASE,
)
LABEL_RE = re.compile(
    r'^\s*(Ответы|Ответ|Зачёт|Зачет|Комментарии|Комментарий|Источники|Источник|Авторы|Автор)\s*:\s*(.*)$',
    re.DOTALL,
)
# Метка внутри строки абзаца: в Word «Ответ: …» и «Комментарий: …» часто идут
# в том же абзаце, что и текст вопроса/ответа, через пробел или сразу после точки.
LABEL_INLINE_RE = re.compile(
    r'(?:(?<=\s)|(?<=[.!?;]))'
    r'(?=(?:Ответы|Ответ|Зачёт|Зачет|Комментарии|Комментарий|Источники|Источник|Авторы|Автор)\s*:)'
)
URLISH_RE = re.compile(r'^\s*(?:https?://|www\.)', re.IGNORECASE)
ANSWER_LABELS = ('Ответ', 'Ответы', 'Зачёт', 'Зачет')
END_LABELS = ('Автор', 'Авторы')

MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.webp': 'image/webp',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
}
EXT_BY_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/webp': 'webp',
    'image/tiff': 'tiff',
}


def qn(ns, tag):
    return '{%s}%s' % (ns, tag)


def normalize_text(text):
    """Чистим пробелы/неразрывные пробелы, сохраняя абзацные переводы строк."""
    text = text.replace('\xa0', ' ').replace('\\xa0', ' ')
    text = text.replace('\u00ad', '')  # мягкий перенос
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    text = re.sub(r'[ \t]+', ' ', text)
    return text.strip()


def paragraph_text(p):
    """Текст абзаца в порядке документа: w:t, w:tab, w:br, w:noBreakHyphen."""
    parts = []
    for el in p.iter():
        if el.tag == qn(W_NS, 't'):
            parts.append(el.text or '')
        elif el.tag == qn(W_NS, 'tab'):
            parts.append('\t')
        elif el.tag in (qn(W_NS, 'br'), qn(W_NS, 'cr')):
            parts.append('\n')
        elif el.tag == qn(W_NS, 'noBreakHyphen'):
            parts.append('-')
    return normalize_text(''.join(parts))


def load_relationships(z):
    """Id связи → путь внутри zip (например word/media/image1.png)."""
    rels = {}
    try:
        root = ET.fromstring(z.read('word/_rels/document.xml.rels'))
    except KeyError:
        return rels
    for rel in root.iter(qn(REL_NS, 'Relationship')):
        rid = rel.get('Id')
        target = rel.get('Target')
        if not rid or not target:
            continue
        if rel.get('TargetMode') == 'External':
            continue
        if target.startswith('/'):
            path = target.lstrip('/')
        else:
            path = posixpath.normpath(posixpath.join('word', target))
        rels[rid] = path
    return rels


def image_ids_in_paragraph(p):
    """rId картинок абзаца в порядке появления (DrawingML и VML)."""
    ids = []

    def add(rid):
        if rid and rid not in ids:
            ids.append(rid)

    for blip in p.iter(qn(A_NS, 'blip')):
        add(blip.get(qn(R_NS, 'embed')) or blip.get(qn(R_NS, 'link')))
    for im in p.iter(qn(V_NS, 'imagedata')):
        add(im.get(qn(R_NS, 'id')) or im.get(qn(O_NS, 'relid')))
    return ids


def read_docx_paragraphs(docx_path):
    """Список абзацев: {'text': str, 'images': [{'mime','ext','data'}, ...]}."""
    with zipfile.ZipFile(docx_path) as z:
        # DOCX — локальный доверенный файл пользователя; ElementTree не тянет
        # внешние сущности (DOCTYPE/ENTITY не раскрывает), defusedxml не нужен.
        root = ET.fromstring(z.read('word/document.xml'))
        rels = load_relationships(z)
        cache = {}
        result = []
        for p in root.iter(qn(W_NS, 'p')):
            text = paragraph_text(p)
            images = []
            seen_hashes = set()
            for rid in image_ids_in_paragraph(p):
                path = rels.get(rid)
                if not path:
                    continue
                ext = posixpath.splitext(path)[1].lower()
                mime = MIME_BY_EXT.get(ext)
                if not mime:
                    # .wdp (JPEG XR) и служебные форматы пропускаем: рядом обычно
                    # есть обычный PNG/JPEG-вариант (image5.png + hdphoto1.wdp).
                    continue
                if path in cache:
                    data = cache[path]
                else:
                    try:
                        data = z.read(path)
                    except KeyError:
                        data = None
                    cache[path] = data
                if not data:
                    continue
                digest = hashlib.sha1(data).hexdigest()
                # Одна и та же картинка бывает продублирована двумя rId.
                if digest in seen_hashes:
                    continue
                seen_hashes.add(digest)
                images.append({
                    'mime': mime,
                    'ext': EXT_BY_MIME.get(mime, 'bin'),
                    'data': data,
                })
            if text or images:
                result.append({'text': text, 'images': images})
        return result


def split_label_lines(text):
    """Режет абзац на логические строки: по переводу строки и по меткам
    («Ответ:», «Зачёт:», «Комментарий:», «Источник:», «Автор:»), которые в
    Word нередко стоят в том же абзаце, что и текст вопроса или ответа."""
    out = []
    for raw_line in text.split('\n'):
        line = raw_line.strip()
        if not line:
            continue
        last = 0
        for m in LABEL_INLINE_RE.finditer(line):
            pos = m.start()
            if pos > last:
                chunk = line[last:pos].strip()
                if chunk:
                    out.append(chunk)
            last = pos
        chunk = line[last:].strip()
        if chunk:
            out.append(chunk)
    return out


def looks_like_question_start(rest):
    """Отличает «2. Текст вопроса…» от строки источников «2. https://…»."""
    first = rest.split('\n', 1)[0].strip()
    if not first:
        return False
    if URLISH_RE.match(first) or '://' in first:
        return False
    low = first.lower()
    if low.startswith(('лоав', 'см.', 'см ', 'см:', 't.me/')):
        return False
    if low.startswith(('дуплет', 'блиц', 'внимание', '[', '(', 'раздаточный')):
        return True
    if len(first) < 25:
        return False
    return '?' in first or len(first) >= 55


def numeric_header_ok(num, rest, current, last_num, tour_seen):
    """Можно ли считать абзац «N. …» заголовком вопроса (а не пунктом списка)."""
    if tour_seen:
        return True
    if current is None:
        return False
    if current.get('closed'):
        return False
    if not current.get('has_answer'):
        # «1.», «2.» внутри текста вопроса или дуплета — это не новый вопрос.
        return False
    if current.get('source_list'):
        # Идёт нумерованный список источников — его пункты не вопросы.
        return False
    if not (num == last_num + 1 or num > last_num):
        return False
    if not rest:
        return True  # «N.» отдельным абзацем — почти всегда заголовок вопроса
    return looks_like_question_start(rest)


def track_section(block, text):
    """Отмечает у блока наличие ответа/автора по тексту строки."""
    m = LABEL_RE.match(text)
    if not m:
        return
    label = m.group(1)
    if label in ANSWER_LABELS:
        block['has_answer'] = True
    elif label in END_LABELS:
        block['finished'] = True


def iter_paragraph_lines(paragraphs):
    """Разбивает абзацы на непустые строки (картинки абзаца — к первой строке):
    в Word заголовок «Вопрос 33:» нередко стоит в том же абзаце, что и хвост
    предыдущего вопроса."""
    for para in paragraphs:
        lines = [ln.strip() for ln in para['text'].split('\n') if ln.strip()]
        if not lines:
            if para['images']:
                yield {'text': '', 'images': para['images']}
            continue
        for idx, line in enumerate(lines):
            yield {'text': line, 'images': para['images'] if idx == 0 else []}


def split_blocks(paragraphs):
    """Делит абзацы на блоки вопросов; служебные заголовки туров обрывают блок.

    Заголовок вопроса: «Вопрос N.» / «Вопрос №N.» / «Вопрос N:» (текст вопроса
    может начинаться в том же абзаце) либо числовая нумерация «N. текст» /
    «N.». Числовая принимается только после заголовка тура или после вопроса
    с уже найденным ответом — иначе «1. https://…» в источниках стал бы
    вопросом.
    """
    blocks: List[Dict[str, Any]] = []
    current: Optional[Dict[str, Any]] = None
    last_num = 0
    tour_seen = False
    for para in iter_paragraph_lines(paragraphs):
        text = para['text'].strip()

        num = None
        rest = ''
        if text:
            m = QUESTION_RE.match(text)
            if m:
                num = int(m.group(1))
                rest = m.group(2).strip()
            else:
                m = NUMERIC_HEADER_RE.match(text)
                if m and numeric_header_ok(int(m.group(1)), m.group(2).strip(), current, last_num, tour_seen):
                    num = int(m.group(1))
                    rest = m.group(2).strip()
                elif m and current is not None:
                    # Отвергнутая строка «N. …» — вероятно, пункт списка источников.
                    current['source_list'] = True
        if num is not None:
            current = {'num': num, 'items': [], 'has_answer': False}
            blocks.append(current)
            last_num = num
            tour_seen = False
            if para['images']:
                for img in para['images']:
                    current['items'].append({'type': 'image', 'value': img})
                current['has_content'] = True
            for chunk in (split_label_lines(rest) if rest else []):
                current['items'].append({'type': 'text', 'value': chunk})
                current['has_content'] = True
                track_section(current, chunk)
            continue

        if text and SECTION_HEADING_RE.match(text):
            tour_seen = True
            if current is not None:
                current['closed'] = True
            continue
        if current is None:
            continue
        if current.get('closed'):
            continue
        if para['images']:
            for img in para['images']:
                current['items'].append({'type': 'image', 'value': img})
            current['has_content'] = True
        if text:
            for chunk in split_label_lines(text):
                current['items'].append({'type': 'text', 'value': chunk})
                current['has_content'] = True
                track_section(current, chunk)
            if not NUMERIC_HEADER_RE.match(text):
                current['source_list'] = False
    return blocks


def image_data_uri(img):
    b64 = base64.b64encode(img['data']).decode('ascii')
    return '![Image](data:%s;base64,%s)' % (img['mime'], b64)


def strip_razdatka_wrapper(parts):
    """
    Аналог stripRazdatkaWrapper из db.ts: убирает «[Раздаточный материал: … ]»,
    оставляя подпись внутри (например название картины с пропуском) и остальной
    текст вопроса. Нужен для вопросов с картинкой (media_path).
    """
    text = '\n\n'.join(p for p in parts if p.strip()).strip()
    m = re.match(r'^\s*\[\s*Раздаточный материал:([\s\S]*?)\]\s*', text, re.IGNORECASE)
    if not m:
        return text
    inner = m.group(1).strip().strip('*').strip()
    rest = text[m.end():].strip()
    return (inner + '\n\n' + rest).strip() if inner else rest


def decorate_question_parts(parts):
    """Собирает вопрос для текстовой раздатки (без картинок) / режима --embed-images."""
    lines = []
    for value in parts:
        value = value.strip()
        if not value:
            continue
        if value.startswith('[Раздаточный материал:'):
            header = value[len('[Раздаточный материал:'):].strip()
            value = '*[Раздаточный материал:*'
            if header:
                value += '\n\n' + header
        elif value == ']':
            value = '*]*'
        lines.append(value)
    return '\n\n'.join(lines).strip()


def save_media_file(img, media_dir):
    """Пишет картинку в media_dir и возвращает путь для поля image (qsns_pics/...)."""
    ext = EXT_BY_MIME.get(img['mime'], 'bin')
    digest = hashlib.sha1(img['data']).hexdigest()[:12]
    filename = 'inline_%s.%s' % (digest, ext)
    media_dir.mkdir(parents=True, exist_ok=True)
    target = media_dir / filename
    if not target.exists() or target.read_bytes() != img['data']:
        target.write_bytes(img['data'])
    return 'qsns_pics/' + filename


def parse_question_block(block, media_dir, embed_images, warnings):
    """Возвращает {id, text, answer, commentary, [image, media_kind, needs_media]}."""
    section = 'question'
    question_parts = []
    question_images = []
    dropped_comment_images = 0
    answer_parts = []
    accepted_parts = []
    commentary_parts = []

    for item in block['items']:
        if item['type'] == 'image':
            if section == 'question':
                if embed_images:
                    question_parts.append(image_data_uri(item['value']))
                else:
                    question_images.append(item['value'])
            elif section == 'answer':
                if embed_images:
                    answer_parts.append(image_data_uri(item['value']))
            else:
                if embed_images:
                    commentary_parts.append(image_data_uri(item['value']))
                else:
                    dropped_comment_images += 1
            continue

        text = item['value'].strip()
        if not text:
            continue
        m = LABEL_RE.match(text)
        if m:
            label = m.group(1)
            rest = m.group(2).strip()
            if label in ('Ответ', 'Ответы'):
                section = 'answer'
                answer_parts.append(rest)
                continue
            if label in ('Зачёт', 'Зачет'):
                section = 'answer'
                accepted_parts.append('Зачёт:' + (' ' + rest if rest else ''))
                continue
            if label in ('Комментарий', 'Комментарии'):
                section = 'commentary'
                if rest:
                    commentary_parts.append(rest)
                continue
            # Источник / Источники / Автор — хвост комментария (как в прежнем JSON)
            section = 'commentary'
            commentary_parts.append(label + ':' + (' ' + rest if rest else ''))
            continue

        if section == 'question':
            question_parts.append(text)
        elif section == 'answer':
            answer_parts.append(text)
        else:
            commentary_parts.append(text)

    answer = '\n\n'.join(p for p in answer_parts if p).strip()
    if accepted_parts:
        accepted = '\n\n'.join(accepted_parts)
        answer = (answer + '\n\n' + accepted).strip() if answer else accepted

    result = {
        'id': block['num'],
        'text': '',
        'answer': answer,
        'commentary': '\n\n'.join(p for p in commentary_parts if p).strip(),
    }

    if question_images and not embed_images:
        if len(question_images) > 1:
            warnings.append(
                'Вопрос %d: картинок в вопросе %d, в поле image пойдёт первая'
                % (block['num'], len(question_images))
            )
        result['text'] = strip_razdatka_wrapper(question_parts)
        result['image'] = save_media_file(question_images[0], media_dir)
        result['media_kind'] = 'graphics'
        result['needs_media'] = 1
    else:
        result['text'] = decorate_question_parts(question_parts)

    if dropped_comment_images:
        warnings.append(
            'Вопрос %d: картинка в комментарии пропущена (--embed-images встроит её в текст)'
            % block['num']
        )
    return result


def convert(docx_path, media_dir, embed_images=False):
    paragraphs = read_docx_paragraphs(docx_path)
    blocks = split_blocks(paragraphs)
    questions = []
    warnings = []
    used_ids = set()
    max_id = 0
    for block in blocks:
        q = parse_question_block(block, media_dir, embed_images, warnings)
        if not q['text']:
            warnings.append('Вопрос %d: пустой текст — пропущен' % q['id'])
            continue
        if not q['answer']:
            warnings.append('Вопрос %d: не найден ответ' % q['id'])
        if q['id'] in used_ids:
            new_id = max(max_id, max(used_ids)) + 1
            warnings.append('Вопрос %d: номер уже встречался — присвоен id %d' % (q['id'], new_id))
            q['id'] = new_id
        used_ids.add(q['id'])
        max_id = max(max_id, q['id'])
        questions.append(q)
    if not blocks:
        warnings.append(
            'Не найдено ни одного блока «Вопрос N» или «N.» — проверьте разметку DOCX '
            '(поддерживаются «Вопрос N.», «Вопрос №N.», «Вопрос N:» и числовая нумерация «N.»)'
        )
    return questions, warnings, len(blocks)


def main(argv=None):
    ap = argparse.ArgumentParser(
        description='DOCX (например Turnir Balkan-2.docx) → JSON вопросов LQUIZ (id, text, answer, commentary).'
    )
    ap.add_argument('input', help='путь к .docx (например "/mnt/g/4GK/Turnir Balkan-2.docx")')
    ap.add_argument(
        '-o', '--output',
        default='questions_BALKAN_2.json',
        help='куда писать JSON (по умолчанию questions_BALKAN_2.json → пакет BALKAN_2)',
    )
    ap.add_argument(
        '--media-dir',
        default='qstns/qsns_pics',
        help='куда сохранять картинки вопросов (по умолчанию qstns/qsns_pics; '
             'в JSON пути вида qsns_pics/inline_<sha1>.<ext>)',
    )
    ap.add_argument(
        '--embed-images', action='store_true',
        help='встроить картинки в текст как data:image/...;base64 (старый формат convert_balkan.py)',
    )
    ap.add_argument('--quiet', action='store_true', help='не печатать сводку')
    args = ap.parse_args(argv)

    src = Path(args.input)
    if not src.is_file():
        print('Ошибка: файл не найден: %s' % src, file=sys.stderr)
        return 1
    media_dir = Path(args.media_dir)
    try:
        questions, warnings, total_blocks = convert(str(src), media_dir, args.embed_images)
    except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
        print('Ошибка чтения DOCX: %s' % exc, file=sys.stderr)
        return 1

    out = Path(args.output)
    if out.parent and not out.parent.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('w', encoding='utf-8') as f:
        json.dump(questions, f, ensure_ascii=False, indent=2)
        f.write('\n')

    media_count = sum(1 for q in questions if q.get('image'))
    embedded = sum(
        1
        for q in questions
        for field in ('text', 'answer', 'commentary')
        for _ in re.finditer(r'data:image/', q[field])
    )
    for w in warnings:
        print('⚠️  ' + w, file=sys.stderr)
    if not args.quiet:
        ids = [q['id'] for q in questions]
        print(
            'Готово: %d вопрос(ов) → %s (блоков в DOCX: %d, картинок: %s)'
            % (
                len(questions),
                out,
                total_blocks,
                ('встроено %d' % embedded) if args.embed_images else ('вынесено в файлы %d' % media_count),
            )
        )
        if ids:
            print('ID: %s' % ', '.join(str(i) for i in ids))
    return 0 if questions else 1


if __name__ == '__main__':
    sys.exit(main())
