import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  IconBold,
  IconCheck,
  IconCheckbox,
  IconChevronLeft,
  IconChevronRight,
  IconClearFormat,
  IconHighlighter,
  IconItalic,
  IconListBullet,
  IconListOrdered,
  IconMinus,
  IconMoreHorizontal,
  IconQuote,
  IconSettings,
  IconSpellCheck,
  IconStrikethrough,
  IconTextColor,
  IconTimer,
  IconTriStateCheckbox,
  IconUnderline,
  IconWrapText,
} from '../shared/Icons';
import { DropdownMenu } from '../shared/Dropdown';
import { NoteEditorSettings, NoteSpellCheckLang } from '../shared/types';
import { SpellCheckEngineStatus } from './spellcheckClient';

export interface NotesFormatToolbarProps {
  noteFontSize: number;
  editorSettings: NoteEditorSettings;
  spellCheckStatus: SpellCheckEngineStatus;
  ignoredWordsCount: number;
  showTextColorMenu: boolean;
  showHighlightMenu: boolean;
  textColorButtonRef: React.MutableRefObject<HTMLButtonElement | null>;
  highlightButtonRef: React.MutableRefObject<HTMLButtonElement | null>;
  onExecFormat: (command: string, value?: string) => void;
  onInsertCheckbox: () => void;
  onInsertTriStateCheckbox: () => void;
  onInsertInlineTimerDraft: () => void;
  onResetFontSize: () => void;
  onToggleTextColorMenu: () => void;
  onToggleHighlightMenu: () => void;
  onClearFormatting: () => void;
  onToggleWordWrap: () => void;
  onToggleSpellCheck: () => void;
  onChangeSpellCheckLang: (lang: NoteSpellCheckLang) => void;
  onResetIgnoredWords: () => void;
}

interface ToolbarItem {
  id: string;
  label: string;
  title: string;
  group: number;
  width: number;
  renderIcon: () => React.ReactNode;
  onAction: () => void;
}

const ITEM_GAP = 2; // gap-0.5
const DIVIDER_WIDTH = 9; // w-px + mx-0.5 + gaps
const OVERFLOW_BTN_WIDTH = 30;
const HORIZONTAL_PADDING = 20; // px-2.5
const MIN_GAP_BETWEEN_SIDES = 10;

export const NotesFormatToolbar: React.FC<NotesFormatToolbarProps> = ({
  noteFontSize,
  editorSettings,
  spellCheckStatus,
  ignoredWordsCount,
  showTextColorMenu,
  showHighlightMenu,
  textColorButtonRef,
  highlightButtonRef,
  onExecFormat,
  onInsertCheckbox,
  onInsertTriStateCheckbox,
  onInsertInlineTimerDraft,
  onResetFontSize,
  onToggleTextColorMenu,
  onToggleHighlightMenu,
  onClearFormatting,
  onToggleWordWrap,
  onToggleSpellCheck,
  onChangeSpellCheckLang,
  onResetIgnoredWords,
}) => {
  const barRef = useRef<HTMLDivElement | null>(null);
  const rightGroupRef = useRef<HTMLDivElement | null>(null);

  const [showOverflowMenu, setShowOverflowMenu] = useState<boolean>(false);
  const [showSettingsMenu, setShowSettingsMenu] = useState<boolean>(false);
  const [settingsSubView, setSettingsSubView] = useState<'root' | 'spellcheck'>(
    'root'
  );

  const closeSettingsMenu = useCallback(() => {
    setShowSettingsMenu(false);
    setSettingsSubView('root');
  }, []);

  const leftItems: ToolbarItem[] = useMemo(
    () => [
      {
        id: 'bold',
        label: 'Gras',
        title: 'Gras (Ctrl+B)',
        group: 0,
        width: 28,
        renderIcon: () => <IconBold size={14} />,
        onAction: () => onExecFormat('bold'),
      },
      {
        id: 'italic',
        label: 'Italique',
        title: 'Italique (Ctrl+I)',
        group: 0,
        width: 28,
        renderIcon: () => <IconItalic size={14} />,
        onAction: () => onExecFormat('italic'),
      },
      {
        id: 'underline',
        label: 'Souligné',
        title: 'Souligné (Ctrl+U)',
        group: 0,
        width: 28,
        renderIcon: () => <IconUnderline size={14} />,
        onAction: () => onExecFormat('underline'),
      },
      {
        id: 'strike',
        label: 'Barré',
        title: 'Barré',
        group: 0,
        width: 28,
        renderIcon: () => <IconStrikethrough size={14} />,
        onAction: () => onExecFormat('strikeThrough'),
      },
      {
        id: 'h1',
        label: 'Titre 1 (H1)',
        title: 'Titre 1 (H1)',
        group: 1,
        width: 28,
        renderIcon: () => <span className="text-[11px] font-bold">H1</span>,
        onAction: () => onExecFormat('formatBlock', 'H1'),
      },
      {
        id: 'h2',
        label: 'Titre 2 (H2)',
        title: 'Titre 2 (H2)',
        group: 1,
        width: 28,
        renderIcon: () => <span className="text-[11px] font-bold">H2</span>,
        onAction: () => onExecFormat('formatBlock', 'H2'),
      },
      {
        id: 'ul',
        label: 'Liste à puces',
        title: 'Liste à puces (- ou + suivi d’Espace)',
        group: 2,
        width: 28,
        renderIcon: () => <IconListBullet size={14} />,
        onAction: () => onExecFormat('insertUnorderedList'),
      },
      {
        id: 'ol',
        label: 'Liste numérotée',
        title: 'Liste numérotée (1. suivi d’Espace)',
        group: 2,
        width: 28,
        renderIcon: () => <IconListOrdered size={14} />,
        onAction: () => onExecFormat('insertOrderedList'),
      },
      {
        id: 'checkbox',
        label: 'Case à cocher',
        title: 'Case à cocher classique ([ ] / [x])',
        group: 2,
        width: 28,
        renderIcon: () => <IconCheckbox size={14} />,
        onAction: onInsertCheckbox,
      },
      {
        id: 'tristate',
        label: 'Case 3 états (Todo)',
        title: 'Case à cocher 3 états : Non commencée [ ], En cours [/], Terminée [x]',
        group: 2,
        width: 28,
        renderIcon: () => <IconTriStateCheckbox size={14} />,
        onAction: onInsertTriStateCheckbox,
      },
      {
        id: 'timer',
        label: 'Timer inline ([timer:00)',
        title: 'Insérer un timer inline ([timer:00 → saisir durée + ])',
        group: 2,
        width: 28,
        renderIcon: () => <IconTimer size={14} />,
        onAction: onInsertInlineTimerDraft,
      },
      {
        id: 'quote',
        label: 'Citation',
        title: 'Citation',
        group: 3,
        width: 28,
        renderIcon: () => <IconQuote size={13} />,
        onAction: () => onExecFormat('formatBlock', 'BLOCKQUOTE'),
      },
      {
        id: 'hr',
        label: 'Ligne séparatrice',
        title: 'Ligne séparatrice',
        group: 3,
        width: 28,
        renderIcon: () => <IconMinus size={13} />,
        onAction: () => onExecFormat('insertHorizontalRule'),
      },
    ],
    [
      onExecFormat,
      onInsertCheckbox,
      onInsertTriStateCheckbox,
      onInsertInlineTimerDraft,
    ]
  );

  const [visibleCount, setVisibleCount] = useState<number>(leftItems.length);

  const computeLayout = useCallback(() => {
    const bar = barRef.current;
    const rightGroup = rightGroupRef.current;
    if (!bar || !rightGroup) return;

    const barWidth = bar.clientWidth;
    const rightWidth = rightGroup.offsetWidth;
    const availableForLeft =
      barWidth - rightWidth - HORIZONTAL_PADDING - MIN_GAP_BETWEEN_SIDES;

    // Calcule la largeur totale requise si tous les éléments de gauche sont affichés
    const measureRange = (count: number): number => {
      let total = 0;
      for (let i = 0; i < count; i++) {
        if (i > 0) {
          total += ITEM_GAP;
          if (leftItems[i].group !== leftItems[i - 1].group) {
            total += DIVIDER_WIDTH;
          }
        }
        total += leftItems[i].width;
      }
      return total;
    };

    if (measureRange(leftItems.length) <= availableForLeft) {
      setVisibleCount(leftItems.length);
      setShowOverflowMenu(false);
      return;
    }

    // Sinon, réserver la place du bouton de débordement et placer un maximum d'éléments sans collision
    const budgetWithOverflow = availableForLeft - OVERFLOW_BTN_WIDTH - ITEM_GAP;
    let fitCount = 0;
    for (let i = 1; i <= leftItems.length; i++) {
      if (measureRange(i) <= budgetWithOverflow) {
        fitCount = i;
      } else {
        break;
      }
    }
    setVisibleCount(fitCount);
  }, [leftItems]);

  useLayoutEffect(() => {
    computeLayout();
  }, [computeLayout, noteFontSize]);

  useEffect(() => {
    const bar = barRef.current;
    const rightGroup = rightGroupRef.current;
    if (!bar || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      computeLayout();
    });
    observer.observe(bar);
    if (rightGroup) observer.observe(rightGroup);
    return () => observer.disconnect();
  }, [computeLayout]);

  const visibleItems = leftItems.slice(0, visibleCount);
  const overflowItems = leftItems.slice(visibleCount);

  return (
    <div
      ref={barRef}
      className="relative px-2.5 py-1.5 border-b border-md-outline flex items-center justify-between gap-2"
    >
      {/* Partie gauche : outils de formatage + menu de débordement automatique */}
      <div className="flex items-center gap-0.5 min-w-0">
        {visibleItems.map((item, idx) => {
          const showDivider =
            idx > 0 && item.group !== visibleItems[idx - 1].group;
          return (
            <React.Fragment key={item.id}>
              {showDivider && (
                <div className="h-4 w-px bg-md-outline mx-0.5 shrink-0" />
              )}
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  item.onAction();
                }}
                className="w-7 h-7 rounded-lg hover:bg-md-surface-high flex items-center justify-center text-md-on-surface shrink-0 transition-colors"
                title={item.title}
                aria-label={item.label}
              >
                {item.renderIcon()}
              </button>
            </React.Fragment>
          );
        })}

        {overflowItems.length > 0 && (
          <DropdownMenu
            placement="top"
            align="start"
            preserveFocus
            open={showOverflowMenu}
            onOpenChange={(next) => {
              setShowOverflowMenu(next);
              if (next) {
                closeSettingsMenu();
              }
            }}
            ariaLabel="Plus d'options de formatage"
            panelClassName="w-56"
            items={overflowItems.map((item, idx) => ({
              id: item.id,
              label: item.label,
              icon: (
                <span className="w-4 h-4 flex items-center justify-center text-md-primary">
                  {item.renderIcon()}
                </span>
              ),
              dividerBefore:
                idx > 0 && item.group !== overflowItems[idx - 1].group,
              onSelect: item.onAction,
            }))}
            renderTrigger={({ open, ref, style, triggerProps }) => (
              <button
                ref={ref}
                style={style}
                {...triggerProps}
                className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                  open
                    ? 'bg-md-primary text-md-on-primary'
                    : 'hover:bg-md-surface-high text-md-on-surface'
                }`}
                title={`Plus d'options (${overflowItems.length})`}
                aria-label="Plus d'options de formatage"
              >
                <IconMoreHorizontal size={15} />
              </button>
            )}
          />
        )}
      </div>

      {/* Partie droite : Taille police + Couleur texte + Surligneur + Effacer + Paramètres d'édition */}
      <div ref={rightGroupRef} className="flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            onResetFontSize();
          }}
          className="px-1.5 h-7 rounded-lg hover:bg-md-surface-high text-[10px] font-mono font-semibold text-md-on-surface-variant"
          title="Taille de police (Ctrl + / Ctrl - pour ajuster, clic pour réinitialiser à 13px)"
        >
          {noteFontSize}px
        </button>
        <button
          ref={textColorButtonRef}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            setShowOverflowMenu(false);
            closeSettingsMenu();
            onToggleTextColorMenu();
          }}
          className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors ${
            showTextColorMenu
              ? 'bg-md-primary text-md-on-primary'
              : 'hover:bg-md-surface-high text-md-on-surface'
          }`}
          title="Couleur du texte sélectionné"
        >
          <IconTextColor size={14} />
        </button>

        <button
          ref={highlightButtonRef}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            setShowOverflowMenu(false);
            closeSettingsMenu();
            onToggleHighlightMenu();
          }}
          className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors ${
            showHighlightMenu
              ? 'bg-md-primary text-md-on-primary'
              : 'hover:bg-md-surface-high text-md-on-surface'
          }`}
          title="Couleur de surlignage (marqueur)"
        >
          <IconHighlighter size={14} />
        </button>

        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            onClearFormatting();
          }}
          className="w-7 h-7 rounded-lg hover:bg-md-surface-high flex items-center justify-center text-md-on-surface-variant hover:text-rose-500"
          title="Annuler la mise en forme (Clear formatting)"
        >
          <IconClearFormat size={14} />
        </button>

        <div className="h-4 w-px bg-md-outline mx-0.5 shrink-0" />

        {/* Bouton compact à l'extrême droite : Paramètres d'édition (Word Wrap & Orthographe) */}
        <DropdownMenu
          placement="top"
          align="end"
          preserveFocus
          open={showSettingsMenu}
          onOpenChange={(next) => {
            setShowSettingsMenu(next);
            if (next) {
              setShowOverflowMenu(false);
              setSettingsSubView('root');
            } else {
              setSettingsSubView('root');
            }
          }}
          panelClassName="w-64 py-1.5 text-xs"
          ariaLabel="Paramètres d'édition des notes"
          renderTrigger={({ open, ref, style, triggerProps }) => (
            <button
              ref={ref}
              style={style}
              {...triggerProps}
              className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors ${
                open
                  ? 'bg-md-primary text-md-on-primary'
                  : 'hover:bg-md-surface-high text-md-on-surface'
              }`}
              title="Paramètres d'édition (Retour à la ligne, Orthographe)"
              aria-label="Paramètres d'édition des notes"
            >
              <IconSettings size={14} />
            </button>
          )}
        >
          {settingsSubView === 'root' ? (
            <>
              <div className="px-3 py-1">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-md-on-surface-variant">
                  Paramètres d'édition
                </p>
              </div>

              {/* Action 1 : Retour à la ligne (Word Wrap) */}
              <button
                type="button"
                role="switch"
                aria-checked={editorSettings.wordWrap}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onToggleWordWrap();
                }}
                className="w-full px-3 py-2 text-left hover:bg-md-surface-high flex items-center justify-between gap-2.5 transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <IconWrapText size={14} className="text-md-primary shrink-0" />
                  <span className="font-medium text-md-on-surface truncate">
                    Retour à la ligne
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                    editorSettings.wordWrap
                      ? 'bg-md-primary'
                      : 'bg-md-surface border border-md-outline'
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 rounded-full transition-transform ${
                      editorSettings.wordWrap
                        ? 'translate-x-3.5 bg-md-on-primary'
                        : 'translate-x-0.5 bg-md-on-surface-variant'
                    }`}
                  />
                </span>
              </button>

              <div className="h-px bg-md-outline my-1" />

              {/* Action 2 : Vérification orthographique (ouvre le sous-menu secondaire) */}
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setSettingsSubView('spellcheck');
                }}
                className="w-full px-3 py-2 text-left hover:bg-md-surface-high flex items-center justify-between gap-2 transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <IconSpellCheck
                    size={14}
                    className="text-md-primary shrink-0"
                  />
                  <span className="font-medium text-md-on-surface truncate">
                    Orthographe
                  </span>
                </span>
                <span className="flex items-center gap-1 shrink-0 text-[10px] font-semibold text-md-on-surface-variant">
                  <span className="px-1.5 py-0.5 rounded-full bg-md-surface">
                    {editorSettings.spellCheck
                      ? editorSettings.spellCheckLang === 'en'
                        ? 'Anglais'
                        : 'Français'
                      : 'Désactivée'}
                  </span>
                  <IconChevronRight size={13} />
                </span>
              </button>
            </>
          ) : (
            /* Sous-menu / Popover secondaire : Vérification orthographique */
            <div className="krono-menu-enter">
              <div className="px-2 pb-1.5 mb-1 border-b border-md-outline flex items-center gap-1.5">
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setSettingsSubView('root');
                  }}
                  className="w-6 h-6 rounded-lg hover:bg-md-surface-high flex items-center justify-center text-md-on-surface-variant hover:text-md-on-surface transition-colors"
                  title="Retour"
                  aria-label="Retour aux paramètres d'édition"
                >
                  <IconChevronLeft size={14} />
                </button>
                <span className="text-[11px] font-bold text-md-on-surface truncate">
                  Vérification orthographique
                </span>
              </div>

              {/* Activation (Toggle) */}
              <button
                type="button"
                role="switch"
                aria-checked={editorSettings.spellCheck}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onToggleSpellCheck();
                }}
                className="w-full px-3 py-2 text-left hover:bg-md-surface-high flex items-center justify-between gap-2.5 transition-colors"
              >
                <span className="font-medium text-md-on-surface">
                  Activer la vérification
                </span>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
                    editorSettings.spellCheck
                      ? 'bg-md-primary'
                      : 'bg-md-surface border border-md-outline'
                  }`}
                >
                  <span
                    className={`inline-block h-3 w-3 rounded-full transition-transform ${
                      editorSettings.spellCheck
                        ? 'translate-x-3.5 bg-md-on-primary'
                        : 'translate-x-0.5 bg-md-on-surface-variant'
                    }`}
                  />
                </span>
              </button>

              <div className="h-px bg-md-outline my-1" />

              {/* Sélection de la langue (Français / Anglais) */}
              <div
                className={`px-3 py-1.5 space-y-1.5 transition-opacity ${
                  editorSettings.spellCheck ? 'opacity-100' : 'opacity-50'
                }`}
              >
                <p className="text-[10px] font-semibold uppercase tracking-wider text-md-on-surface-variant">
                  Langue de correction
                </p>
                <div className="space-y-1" role="radiogroup" aria-label="Langue de correction">
                  {(
                    [
                      { id: 'fr', label: 'Français', code: 'FR' },
                      { id: 'en', label: 'Anglais', code: 'EN' },
                    ] as const
                  ).map((langOpt) => {
                    const selected =
                      editorSettings.spellCheckLang === langOpt.id;
                    return (
                      <button
                        key={langOpt.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onChangeSpellCheckLang(langOpt.id);
                        }}
                        className={`w-full px-2.5 py-1.5 rounded-xl text-left flex items-center justify-between gap-2 transition-colors ${
                          selected
                            ? 'bg-md-primary-container text-md-on-primary-container font-semibold'
                            : 'bg-md-surface hover:bg-md-surface-high text-md-on-surface'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <span className="text-[10px] font-mono font-bold opacity-75">
                            {langOpt.code}
                          </span>
                          <span>{langOpt.label}</span>
                        </span>
                        {selected && <IconCheck size={12} />}
                      </button>
                    );
                  })}
                </div>

                {editorSettings.spellCheck && (
                  <p className="pt-0.5 text-[10px] text-md-on-surface-variant flex items-center justify-between">
                    <span>
                      {spellCheckStatus === 'loading'
                        ? 'Chargement du dictionnaire…'
                        : spellCheckStatus === 'error'
                        ? 'Erreur de chargement'
                        : 'Clic sur un mot souligné pour corriger'}
                    </span>
                  </p>
                )}
              </div>

              {ignoredWordsCount > 0 && (
                <>
                  <div className="h-px bg-md-outline my-1" />
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      onResetIgnoredWords();
                    }}
                    className="w-full px-3 py-1.5 text-left text-[11px] font-medium text-md-on-surface-variant hover:text-rose-500 hover:bg-md-surface-high transition-colors"
                  >
                    Réinitialiser les mots ignorés ({ignoredWordsCount})
                  </button>
                </>
              )}
            </div>
          )}
        </DropdownMenu>
      </div>
    </div>
  );
};

export default NotesFormatToolbar;
