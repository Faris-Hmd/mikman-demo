import sys
import pexpect
import shlex

def cleanup_router(host, user, password):
    q_user = shlex.quote(user)
    q_host = shlex.quote(host)
    # Safely remove existing hotspot directory/files without script errors on RouterOS 6/7
    clean_cmd = '{ :do { /file remove [find where name="hotspot" or name~"^hotspot/"] } on-error={} }'
    cmd = f'ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=8 {q_user}@{q_host} "{clean_cmd}"'
    print(f"Connecting to {user}@{host} with cleanup command...")
    
    child = pexpect.spawn(cmd, timeout=15)
    
    patterns = [
        pexpect.TIMEOUT,
        r'(?i)password:',
        r'(?i)are you sure you want to continue',
        pexpect.EOF
    ]
    
    index = child.expect(patterns, timeout=8)
    if index == 0:
        print("\nTimeout waiting for connection.")
        return False
    elif index == 2:
        child.sendline('yes')
        index = child.expect([pexpect.TIMEOUT, r'(?i)password:', pexpect.EOF], timeout=8)
    
    if index == 1:
        child.sendline(password)
        child.expect(pexpect.EOF, timeout=15)
    
    child.close()
    print("\nCleanup completed.")
    return True

if __name__ == '__main__':
    if len(sys.argv) < 4:
        print("Usage: python3 cleanup_router.py <host> <user> <password>")
        sys.exit(1)
        
    host = sys.argv[1]
    user = sys.argv[2]
    password = sys.argv[3]
    
    cleanup_router(host, user, password)
