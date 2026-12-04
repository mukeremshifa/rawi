---
version: alpha
name: Rawi
description: A calm study workspace. Cool greys, one blue-indigo accent, hairlines over boxes, serif only for long reading.
colors:
  background: '#FCFDFE'
  surface: '#F8F9FA'
  card: '#FFFFFF'
  muted: '#F1F3F5'
  hover: '#EBEDEF'
  selected: '#E5E7EA'
  border: '#DEE0E4'
  border-strong: '#BABEC4'
  muted-foreground: '#5C6167'
  foreground: '#181B1F'
  primary: '#3D5FBB'
  primary-hover: '#3050AA'
  primary-text: '#3556B1'
  primary-subtle: '#E8F0FF'
  primary-subtle-border: '#C2D4FD'
  on-primary: '#FFFFFF'
  success: '#14874E'
  success-text: '#036639'
  success-subtle: '#E3F8E9'
  warning: '#E49E22'
  warning-text: '#7E4F04'
  warning-subtle: '#FFF4D7'
  danger: '#CC2827'
  danger-text: '#B7191C'
  danger-subtle: '#FFEFEC'
  meter-track: '#E5E7EA'
  meter-fill: '#5C6167'
  dark-background: '#0D0E10'
  dark-surface: '#121416'
  dark-card: '#121416'
  dark-muted: '#181A1C'
  dark-hover: '#1D1F23'
  dark-selected: '#232529'
  dark-border: '#292B30'
  dark-border-strong: '#474B51'
  dark-muted-foreground: '#A7ABB1'
  dark-foreground: '#E9EBEE'
  dark-primary: '#4267CA'
  dark-primary-hover: '#5076DB'
  dark-primary-text: '#90AFF8'
  dark-primary-subtle: '#19233C'
typography:
  display:
    fontFamily: Source Serif 4
    fontSize: 32px
    fontWeight: 600
    lineHeight: 1.25
  title:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: 600
    lineHeight: 1.33
  heading:
    fontFamily: Inter
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.4
  reading:
    fontFamily: Source Serif 4
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.7
  body:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.57
    fontFeature: "'cv11', 'ss01'"
  label:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.54
  caption:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.33
  numeric:
    fontFamily: JetBrains Mono
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.54
rounded:
  sm: 4px
  md: 6px
  lg: 8px
  xl: 12px
  full: 9999px
spacing:
  hairline: 4px
  tight: 8px
  snug: 12px
  base: 16px
  gutter: 24px
  section: 40px
  page: 64px
components:
  button-primary:
    backgroundColor: '{colors.primary}'
    textColor: '{colors.on-primary}'
    rounded: '{rounded.md}'
    height: 32px
    padding: 0 12px
    typography: '{typography.label}'
  button-secondary:
    backgroundColor: '{colors.card}'
    textColor: '{colors.foreground}'
    borderColor: '{colors.border-strong}'
    rounded: '{rounded.md}'
    height: 32px
    padding: 0 12px
  button-ghost:
    backgroundColor: transparent
    textColor: '{colors.foreground}'
    hoverBackground: '{colors.hover}'
    rounded: '{rounded.md}'
  card:
    backgroundColor: '{colors.card}'
    borderColor: '{colors.border}'
    rounded: '{rounded.lg}'
    padding: 16px
  sidebar:
    backgroundColor: '{colors.surface}'
    borderColor: '{colors.border}'
    width: 240px
  nav-item:
    height: 32px
    rounded: '{rounded.md}'
    textColor: '{colors.muted-foreground}'
  nav-item-active:
    backgroundColor: '{colors.selected}'
    textColor: '{colors.foreground}'
    iconColor: '{colors.primary-text}'
  input:
    backgroundColor: '{colors.card}'
    borderColor: '{colors.border-strong}'
    rounded: '{rounded.md}'
    height: 32px
  meter:
    trackColor: '{colors.meter-track}'
    fillColor: '{colors.meter-fill}'
    height: 6px
    rounded: '{rounded.full}'
---

# Rawi

## Overview

Rawi is a study workspace for university students. It turns a course into a study plan of topics, with a topic page for theory and then practice, a knowledge map, a daily streak and an AI tutor. The feel is calm, focused and trustworthy: a tool a student keeps open for hours, not a game. Density sits between a productivity app and a reading app. Tool surfaces are compact, reading surfaces are generous.

The app shell is fixed: a 240px sidebar on the left (account menu, global navigation, course switcher, the current course's sections) and one scrolling main column. Every new screen lives inside that shell.

## Colors

One cool grey scale does almost all the work. Each grey has a single job: page, subtle surface, control background, hover, selected, hairline, strong border, muted text, body text.

There is one accent, a restrained blue-indigo (`primary`). It marks the primary action, focus rings, the current navigation item's icon, selection and links in prose. Nothing else is coloured with it.

Meaning colours (success, warning, danger) appear only where a state carries meaning: answer feedback, errors, destructive actions and urgent deadlines. Each has a text stop and a quiet subtle fill.

Progress and evidence are drawn in greys, never green or red, because colour would read as a grade. Dark mode is its own scale, not an inversion, and keeps body text slightly off white.

## Typography

Three faces, one job each. Inter for all interface text. Source Serif 4 only for long reading (lessons, tutor turns, explanations) and large display headings. JetBrains Mono for numbers that are compared, codes and timers, with tabular figures.

Interface text sits at 13px to 14px. The scale is fixed: 12, 13, 14, 16, 20, 24, 32. Reading text follows the learner's size preference and is capped at about 68 characters per line.

## Layout

A 4px base, with spacing named by role: 4px from an icon to its label, 8px inside a control, 12px between related controls, 16px default gap, 24px panel padding and gutters, 40px between page sections, 64px around empty states.

Pages have a clear heading, a short description, then content. Lists and sections are separated by hairlines and whitespace rather than boxes.

## Elevation & Depth

Elevation means distance from the page, not importance. Surfaces are flat with a 1px hairline. Buttons and cards get the faintest raised shadow. Real shadows belong only to things that float: menus, popovers, dialogs and sheets.

## Shapes

6px radius for controls, 8px for containers, 12px at most for large panels. Meters and pills are fully rounded. No heavy rounding elsewhere.

## Components

Buttons: one primary per view, for the action the page exists for. Secondary for other actions, ghost inside toolbars, rows and menus, destructive only for actions that remove or end something. Controls are 28px to 36px tall.

Cards are only for a genuinely separate object, such as one course in a grid or a self-contained prompt. Icons are Lucide line icons at 16px.

Meters show a proportion of countable facts ("4 of 11 topics") in greys, always with the count in text beside them.

## Do's and Don'ts

- Do keep the existing sidebar and shell.
- Do use the accent sparingly, once or twice per screen.
- Do write labels in plain sentence case with no em dashes or semicolons.
- Do design both light and dark.
- Don't add gradients, glassmorphism, illustrations or decorative colour.
- Don't box every section in a card.
- Don't colour progress green or red, or show a mastery percentage.
- Don't use the serif for interface text.
