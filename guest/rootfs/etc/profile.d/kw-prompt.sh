# unkernel: Azure Linux 4.0 interactive prompt and immediate bash history flush.
export LANG=${LANG:-C.UTF-8}
PS1='\[\033[38;2;60;155;255m\]azurelinux\[\033[0m\] \[\033[36m\]\w \[\033[35m\]⇒\[\033[0m\] '
case ${PROMPT_COMMAND-} in
*'history -a'*) ;;
*) PROMPT_COMMAND="history -a${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;;
esac
