# Simple subagent tool for pi
def greet(name):
    return f"Hello, {name}!"

def add(a, b):
    return a + b

def main():
    print(greet("max"))
    print(add(2, 3))

if __name__ == "__main__":
    main()